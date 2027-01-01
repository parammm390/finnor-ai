import {
  type ExecutionGrant, type ExecutionGrantScope, type ExecutionOperation, executionOperations,
  signExecutionGrant, verifyExecutionGrant,
} from "./capability";
import { digest } from "../../../governed-execution/src/canonical";
import {
  type ExecutionEnvelope, type ExecutionOutboxRecord, type ExecutionReader, type ExecutionReceipt,
  type ExecutionRequest, type ExecutionWriter, envelopeFor, proofMatches, receipt,
} from "./outbox";
import { checkExposure, reserveExposure, resolveExposure, setExposureLimit } from "./reservation";
import { principalScopes, revokePrincipalScopes } from "./revocation";
import { checkSaga, type WriteOperation } from "./saga";
import { type ExecutionAuth, type ExecutionTransaction, PostgresExecutionStore, ExecutionRejected, requireExecution, key, units } from "./store";

interface Lease {
  readonly epoch: number;
  readonly principalId: string;
  readonly expiresAt: number;
  readonly consumed: boolean;
}

interface Adapter {
  readonly reader: ExecutionReader;
  readonly writer?: ExecutionWriter;
}

export interface ExecutionBoundary {
  // Back these checks with current Policy, Authority and the exact approved
  // BusinessEffect in the same transaction; do not return cached decisions.
  control(tx: ExecutionTransaction, context: ExecutionAuth): Promise<boolean>;
  policyVersion(tx: ExecutionTransaction, target: string): Promise<string | undefined>;
  grant(tx: ExecutionTransaction, context: ExecutionAuth, target: string, scope: ExecutionGrantScope): Promise<boolean>;
  effect(tx: ExecutionTransaction, context: ExecutionAuth, envelope: ExecutionEnvelope):
    Promise<{ readonly poolId: string } | undefined>;
}

export class ExecutionBroker {
  private readonly adapters = new Map<string, Adapter>();
  private readonly secret: Buffer;

  constructor(private readonly store: PostgresExecutionStore, private readonly boundary: ExecutionBoundary,
    secret: Buffer, private readonly now: () => number = Date.now) {
    requireExecution(secret.length >= 32, "INVALID_SIGNING_KEY");
    this.secret = Buffer.from(secret);
  }

  registerAdapter(id: string, reader: ExecutionReader, writer?: ExecutionWriter): void {
    requireExecution(id && !this.adapters.has(id) && !Object.is(reader, writer), "INVALID_ADAPTER");
    this.adapters.set(id, { reader, writer });
  }

  private control<T>(context: ExecutionAuth, run: (tx: ExecutionTransaction) => Promise<T>): Promise<T> {
    return this.store.transact(context, async tx => {
      requireExecution(await this.boundary.control(tx, context), "CONTROL_NOT_AUTHORIZED");
      return run(tx);
    });
  }

  qualifyAdapter(context: ExecutionAuth, adapterId: string, operations: readonly WriteOperation[]): Promise<void> {
    requireExecution(this.adapters.get(adapterId)?.writer
      && operations.every(op => op !== ("observe" as ExecutionOperation) && executionOperations.includes(op)), "INVALID_ADAPTER_OPERATIONS");
    return this.control(context, tx => tx.put("adapter", adapterId, operations));
  }

  setExposureLimit(context: ExecutionAuth, poolId: string, limit: number): Promise<void> {
    return this.control(context, tx => setExposureLimit(tx, poolId, limit));
  }

  revokePrincipal(context: ExecutionAuth, principalId: string): Promise<void> {
    return this.control(context, tx => revokePrincipalScopes(tx, principalId, false));
  }

  revokeLease(context: ExecutionAuth, adapterId: string, target: string): Promise<void> {
    return this.control(context, async tx => {
      const id = key(adapterId, target);
      const lease = await tx.get<Lease>("lease", id);
      if (lease) await tx.put("lease", id, { ...lease, consumed: true });
    });
  }

  issueGrant(context: ExecutionAuth, target: string, scope: ExecutionGrantScope): Promise<ExecutionGrant> {
    return this.store.transact(context, async tx => {
      const { auth } = context;
      const principal = await principalScopes(tx, auth.userId);
      const version = await this.boundary.policyVersion(tx, target);
      requireExecution(target && version && !principal.departed && scope.expiresAt > this.now()
        && await this.boundary.grant(tx, context, target, scope), "GRANT_NOT_AUTHORIZED");
      return signExecutionGrant(this.secret, { ...scope, tenantId: auth.tenantId, principalId: auth.userId,
        target, policyVersion: version, generation: principal.generation });
    });
  }

  acquireLease(context: ExecutionAuth, grant: ExecutionGrant, adapterId: string,
    operation: WriteOperation, expiresAt: number): Promise<number> {
    return this.store.transact(context, async tx => {
      const scope = await this.checkGrant(tx, context, grant, grant.body.target, operation);
      const id = key(adapterId, grant.body.target);
      requireExecution(units(expiresAt) && this.now() < expiresAt && expiresAt <= scope.expiresAt, "LEASE_EXPIRY");
      const prior = await tx.get<Lease>("lease", id);
      requireExecution((prior?.epoch ?? 0) < Number.MAX_SAFE_INTEGER, "LEASE_EPOCH_EXHAUSTED");
      const epoch = (prior?.epoch ?? 0) + 1;
      await tx.put("lease", id, { epoch, principalId: context.auth.userId, expiresAt, consumed: false });
      return epoch;
    });
  }

  prepare(context: ExecutionAuth, grant: ExecutionGrant, request: ExecutionRequest): Promise<ExecutionReceipt> {
    const envelope = envelopeFor(context.auth.tenantId, context.auth.userId, structuredClone(request));
    const submittedGrant = structuredClone(grant);
    return this.store.transact(context, async tx => {
      const id = envelope.request.idempotencyKey;
      const existing = await tx.get<ExecutionOutboxRecord>("outbox", id);
      if (existing) {
        requireExecution(existing.envelope.principalId === context.auth.userId
          && existing.envelope.requestDigest === envelope.requestDigest, "REQUEST_ID_UNAVAILABLE");
        await this.checkGrant(tx, context, submittedGrant, envelope.request.target, envelope.request.operation);
        return receipt(existing);
      }
      return receipt(await this.prepareRecord(tx, context, envelope, submittedGrant));
    });
  }

  private async prepareRecord(tx: ExecutionTransaction, context: ExecutionAuth, envelope: ExecutionEnvelope,
    grant: ExecutionGrant, remedyOf?: string): Promise<ExecutionOutboxRecord> {
    const { scope, poolId } = await this.checkWrite(tx, context, envelope, grant);
    await reserveExposure(tx, poolId, scope.maxExposure, envelope.request.exposure);
    const record: ExecutionOutboxRecord = { envelope, grant, poolId, status: "READY", effectCredit: 0, remedyOf };
    await tx.put("outbox", envelope.request.idempotencyKey, record);
    return record;
  }

  async dispatch(context: ExecutionAuth, id: string): Promise<Pick<ExecutionReceipt, "status" | "effectCredit">> {
    const claimed = await this.store.transact(context, async tx => {
      const record = await this.ownRecord(tx, context, id);
      if (record.status !== "READY") return { record, claimed: false };
      const hold = { ...record, status: "AMBIGUOUS_HOLD" } as const;
      await tx.put("outbox", id, hold);
      return { record: hold, claimed: true };
    });
    if (!claimed.claimed) return { status: claimed.record.status, effectCredit: claimed.record.effectCredit };

    const record = await this.store.transact(context, async tx => {
      const current = await this.ownRecord(tx, context, id);
      if (current.status !== "AMBIGUOUS_HOLD") return current;
      const { envelope, grant } = current;
      let check;
      try {
        check = await this.checkWrite(tx, context, envelope, grant);
        requireExecution(current.poolId === check.poolId, "EXPOSURE_SCOPE_CHANGED");
        await checkExposure(tx, check.poolId, check.scope.maxExposure, 0);
        await tx.put("lease", check.leaseId, { ...check.lease, consumed: true });
        // Check the clock after the last asynchronous lock/write, not just at admission.
        this.checkDeadlines(envelope.request, check.scope, check.lease);
      } catch (error) {
        if (!(error instanceof ExecutionRejected)) throw error;
        await resolveExposure(tx, current.poolId, envelope.request.exposure, false);
        const blocked = { ...current, status: "BLOCKED_BEFORE_SEND" } as const;
        await tx.put("outbox", id, blocked);
        return blocked;
      }

      try {
        void Promise.resolve(check.writer.send(structuredClone(envelope))).catch(() => {});
      } catch {
        // A synchronous exception after invocation also cannot prove no write.
      }
      return current;
    });
    // Do not wait for a reply that may never arrive; the durable hold and
    // destination reader also cover workers that terminate at this point.
    return { status: record.status, effectCredit: record.effectCredit };
  }

  cancelBeforeSend(context: ExecutionAuth, grant: ExecutionGrant, id: string): Promise<void> {
    return this.store.transact(context, async tx => {
      const record = await this.ownRecord(tx, context, id);
      const { request } = record.envelope;
      await this.checkGrant(tx, context, grant, request.target, request.operation);
      requireExecution(record.status === "READY", "CANCELLATION_REQUIRES_RECONCILIATION");
      await resolveExposure(tx, record.poolId, request.exposure, false);
      await tx.put("outbox", id, { ...record, status: "CANCELLED_BEFORE_SEND" });
    });
  }

  static compensationId(original: ExecutionEnvelope, kind: "cancel" | "remedy"): string {
    return "remedy:" + digest([original.requestDigest, kind]);
  }

  prepareCompensation(context: ExecutionAuth, grant: ExecutionGrant, originalId: string, kind: "cancel" | "remedy",
    request: ExecutionRequest): Promise<ExecutionReceipt> {
    const envelope = envelopeFor(context.auth.tenantId, context.auth.userId, structuredClone(request));
    const submittedGrant = structuredClone(grant);
    return this.store.transact(context, async tx => {
      const original = await tx.get<ExecutionOutboxRecord>("outbox", originalId);
      requireExecution(original && !original.remedyOf
        && (original.status === "CONFIRMED" || (kind === "remedy" && original.status === "NOT_APPLIED")),
      "COMPENSATION_REQUIRES_RESOLVED_EFFECT");
      const prior = original.envelope.request;
      const { saga } = prior;
      const step = kind === "cancel" ? saga.cancelAction : saga.remedyAction;
      const r = envelope.request;
      requireExecution(step && r.idempotencyKey === ExecutionBroker.compensationId(original.envelope, kind)
        && r.operation === step.operation && r.action === step.action && r.target === prior.target
        && r.adapterId === prior.adapterId && r.evidence.expectedAccount === prior.evidence.expectedAccount
        && units(r.exposure) && r.exposure <= step.maxExposure && r.exposure <= saga.maxLossLimit - prior.exposure
        && r.deadline <= saga.remedyDeadline && this.now() < saga.remedyDeadline
        && r.saga?.cancelAction === null && r.saga?.remedyAction === null
        && r.saga.maxLossLimit <= saga.maxLossLimit - prior.exposure, "COMPENSATION_OUT_OF_CONTRACT");
      await this.checkGrant(tx, context, submittedGrant, r.target, r.operation);
      // Even an automatic remedy needs a fresh grant and an exact BusinessEffect.
      requireExecution(saga.compensationPolicy === "automatic" || await this.boundary.control(tx, context),
        "COMPENSATION_REQUIRES_REVIEW");
      const existing = await tx.get<ExecutionOutboxRecord>("outbox", r.idempotencyKey);
      if (original.remedyKey) {
        requireExecution(original.remedyKey === r.idempotencyKey && existing?.envelope.requestDigest === envelope.requestDigest,
          "COMPENSATION_ALREADY_BOUND");
        return receipt(existing);
      }
      requireExecution(!existing, "REQUEST_ID_UNAVAILABLE");
      const record = await this.prepareRecord(tx, context, envelope, submittedGrant, originalId);
      requireExecution(record.poolId === original.poolId, "COMPENSATION_EXPOSURE_SCOPE_CHANGED");
      await tx.put("outbox", originalId, { ...original, remedyKey: r.idempotencyKey });
      return receipt(record);
    });
  }

  async reconcile(context: ExecutionAuth, observerGrant: ExecutionGrant, id: string): Promise<ExecutionReceipt> {
    const load = (tx: ExecutionTransaction) => this.loadForObservation(tx, context, observerGrant, id);
    const original = await this.store.transact(context, load);
    if (original.status !== "AMBIGUOUS_HOLD" && original.status !== "UNCREDITED_MISMATCH") return receipt(original);
    const reader = this.adapters.get(original.envelope.request.adapterId)?.reader;
    requireExecution(reader, "ADAPTER_UNAVAILABLE");
    const observation = await reader.read(structuredClone(original.envelope));
    return this.store.transact(context, async tx => {
      const current = await load(tx);
      if ((current.status !== "AMBIGUOUS_HOLD" && current.status !== "UNCREDITED_MISMATCH")
        || observation.kind === "UNKNOWN") return receipt(current);
      const exact = proofMatches(current.envelope, observation.proof);
      const status = !exact ? "UNCREDITED_MISMATCH" : observation.kind === "PRESENT" ? "CONFIRMED" : "NOT_APPLIED";
      const record: ExecutionOutboxRecord = { ...current, status, effectCredit: status === "CONFIRMED" ? 1 : 0,
        proof: exact ? observation.proof : undefined };
      if (exact) await resolveExposure(tx, current.poolId, current.envelope.request.exposure, status === "CONFIRMED");
      await tx.put("outbox", id, record);
      return receipt(record);
    });
  }

  private async loadForObservation(tx: ExecutionTransaction, context: ExecutionAuth, grant: ExecutionGrant, id: string) {
    const record = await tx.get<ExecutionOutboxRecord>("outbox", id);
    requireExecution(record && (record.envelope.principalId === context.auth.userId || await this.boundary.control(tx, context)),
      "REQUEST_ID_UNAVAILABLE");
    await this.checkGrant(tx, context, grant, record.envelope.request.target, "observe");
    return record;
  }

  private async ownRecord(tx: ExecutionTransaction, context: ExecutionAuth, id: string): Promise<ExecutionOutboxRecord> {
    const record = await tx.get<ExecutionOutboxRecord>("outbox", id);
    requireExecution(record?.envelope.principalId === context.auth.userId, "REQUEST_ID_UNAVAILABLE");
    return record;
  }

  private async checkGrant(tx: ExecutionTransaction, context: ExecutionAuth, grant: ExecutionGrant, target: string,
    operation: ExecutionOperation): Promise<ExecutionGrantScope> {
    const scope = verifyExecutionGrant(this.secret, grant);
    const { body } = grant;
    requireExecution(body.tenantId === tx.tenantId && body.principalId === context.auth.userId && body.target === target
      && scope.allowedOperations.includes(operation), "OPERATION_NOT_GRANTED");
    const principal = await principalScopes(tx, body.principalId);
    requireExecution(!principal.departed && principal.generation === body.generation, "GRANT_REVOKED");
    requireExecution(await this.boundary.policyVersion(tx, target) === body.policyVersion, "POLICY_CHANGED");
    requireExecution(await this.boundary.grant(tx, context, target, { ...scope, allowedOperations: [operation] }),
      "OPERATION_ACCESS_CHANGED");
    requireExecution(this.now() < scope.expiresAt, "GRANT_EXPIRED");
    return scope;
  }

  private checkDeadlines(request: ExecutionRequest, scope: ExecutionGrantScope, lease: Lease): void {
    const now = this.now();
    requireExecution(now < request.deadline && now < scope.expiresAt && now < lease.expiresAt, "DISPATCH_EXPIRED");
  }

  private async checkWrite(tx: ExecutionTransaction, context: ExecutionAuth, envelope: ExecutionEnvelope, grant: ExecutionGrant) {
    const { request } = envelope;
    const { evidence } = request;
    requireExecution(request.idempotencyKey && request.action && request.actorId && request.version && units(request.deadline)
      && evidence?.expectedDestinationProof && evidence.expectedAccount && units(evidence.expectedEpoch) && evidence.expectedEpoch > 0
      && evidence.expectedActor === request.actorId && evidence.expectedRequestId === request.idempotencyKey
      && evidence.expectedVersion === request.version, "INVALID_EVIDENCE_CONTRACT");
    checkSaga(request.saga, request.exposure, request.deadline);
    const scope = await this.checkGrant(tx, context, grant, request.target, request.operation);
    const writer = this.adapters.get(request.adapterId)?.writer;
    const permitted = await tx.get<readonly WriteOperation[]>("adapter", request.adapterId);
    requireExecution(writer && permitted?.includes(request.operation), "ADAPTER_READ_ONLY");
    const leaseId = key(request.adapterId, request.target);
    const lease = await tx.get<Lease>("lease", leaseId);
    requireExecution(lease?.epoch === evidence.expectedEpoch && lease.principalId === context.auth.userId
      && !lease.consumed, "STALE_FENCE");
    const authorization = await this.boundary.effect(tx, context, envelope);
    requireExecution(authorization?.poolId, "BUSINESS_EFFECT_NOT_AUTHORIZED");
    this.checkDeadlines(request, scope, lease);
    return { scope, poolId: authorization.poolId, leaseId, lease, writer };
  }
}
