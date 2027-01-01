import type { ExecutionAuth, ExecutionTransaction, PostgresExecutionStore } from "./store";
import { requireExecution, units } from "./store";
import { principalScopes, revokePrincipalScopes } from "./revocation";

const phases = ["delivered", "acknowledged", "accepted", "completed", "verified"] as const;
export type AssignmentPhase = typeof phases[number];

export interface ScopedPromise {
  readonly obligationId: string;
  readonly scopeRef: string;
  readonly instruction: string;
  readonly deadline: number;
}

export interface AssignmentEvidence {
  readonly phase: AssignmentPhase;
  readonly actorId: string;
  readonly proofRef: string;
  readonly at: number;
}

interface PromiseRecord {
  readonly brief: ScopedPromise;
  readonly assignee: string | null;
  readonly revision: number;
  readonly phase: "assigned" | "blocked" | AssignmentPhase;
  readonly evidence: readonly (AssignmentEvidence & { readonly revision: number })[];
  readonly handoffs: readonly { readonly from: string | null; readonly to: string | null; readonly at: number;
    readonly by: string; readonly reason: "declined" | "departed" }[];
}

export interface AssignmentBoundary {
  supervise(tx: ExecutionTransaction, context: ExecutionAuth): Promise<boolean>;
  // Return potential replacements. The independent eligible check remains
  // necessary for each obligation and for every subsequent access.
  candidates(tx: ExecutionTransaction, brief: ScopedPromise): Promise<readonly string[]>;
  eligible(tx: ExecutionTransaction, userId: string, brief: ScopedPromise): Promise<boolean>;
  verifyEvidence(tx: ExecutionTransaction, context: ExecutionAuth, brief: ScopedPromise, assignee: string,
    revision: number, evidence: AssignmentEvidence): Promise<boolean>;
}

export class EmployeeAccountability {
  constructor(private readonly store: PostgresExecutionStore, private readonly boundary: AssignmentBoundary,
    private readonly now: () => number = Date.now) {}

  assign(context: ExecutionAuth, brief: ScopedPromise, assignee: string): Promise<void> {
    const { obligationId, scopeRef, instruction, deadline } = brief;
    const scoped = { obligationId, scopeRef, instruction, deadline };
    return this.store.transact(context, async tx => {
      requireExecution(await this.boundary.supervise(tx, context), "ASSIGNMENT_CONTROL_DENIED");
      requireExecution(obligationId && scopeRef && instruction && units(deadline) && deadline > this.now(), "INVALID_OBLIGATION");
      requireExecution(!await tx.get("promise", obligationId), "OBLIGATION_ALREADY_ASSIGNED");
      requireExecution(await this.eligible(tx, assignee, scoped), "ASSIGNEE_INELIGIBLE");
      const record: PromiseRecord = { brief: scoped, assignee, revision: 1, phase: "assigned", evidence: [], handoffs: [] };
      await tx.put("promise", obligationId, record);
    });
  }

  workFor(context: ExecutionAuth): Promise<readonly { readonly brief: ScopedPromise; readonly revision: number;
    readonly phase: PromiseRecord["phase"] }[]> {
    return this.store.transact(context, async tx => {
      const result = [];
      for (const [, row] of await tx.list<PromiseRecord>("promise")) {
        if (row.assignee === context.auth.userId && await this.eligible(tx, row.assignee, row.brief)) {
          result.push({ brief: row.brief, revision: row.revision, phase: row.phase });
        }
      }
      return result;
    });
  }

  record(context: ExecutionAuth, obligationId: string, revision: number, phase: AssignmentPhase, proofRef: string): Promise<void> {
    return this.store.transact(context, async tx => {
      const row = await tx.get<PromiseRecord>("promise", obligationId);
      const actorId = context.auth.userId;
      requireExecution(row?.assignee && row.revision === revision && await this.eligible(tx, row.assignee, row.brief),
        "ASSIGNMENT_UNAVAILABLE");
      const index = phases.indexOf(phase);
      const previous = row.phase === "assigned" ? -1 : phases.indexOf(row.phase as AssignmentPhase);
      requireExecution(index >= 0 && index === previous + 1 && proofRef, "ASSIGNMENT_TRANSITION_DENIED");
      const participantPhase = phase === "acknowledged" || phase === "accepted" || phase === "completed";
      requireExecution(participantPhase ? actorId === row.assignee : actorId !== row.assignee, "WRONG_ASSIGNMENT_ACTOR");
      const evidence: AssignmentEvidence = { phase, actorId, proofRef, at: this.now() };
      requireExecution(evidence.at >= (row.evidence.at(-1)?.at ?? 0)
        && !row.evidence.some(item => item.proofRef === proofRef)
        && await this.boundary.verifyEvidence(tx, context, row.brief, row.assignee, revision, evidence),
      "ASSIGNMENT_PROOF_REJECTED");
      await tx.put("promise", obligationId, { ...row, phase, evidence: [...row.evidence, { ...evidence, revision }] });
    });
  }

  decline(context: ExecutionAuth, obligationId: string, revision: number): Promise<void> {
    return this.store.transact(context, async tx => {
      const row = await tx.get<PromiseRecord>("promise", obligationId);
      requireExecution(row?.assignee === context.auth.userId && row.revision === revision
        && row.phase !== "verified", "ASSIGNMENT_UNAVAILABLE");
      await this.transfer(tx, context.auth.userId, context.auth.userId, "declined");
    });
  }

  depart(context: ExecutionAuth, userId: string): Promise<void> {
    return this.store.transact(context, async tx => {
      requireExecution(await this.boundary.supervise(tx, context), "ASSIGNMENT_CONTROL_DENIED");
      await this.transfer(tx, context.auth.userId, userId, "departed");
    });
  }

  private async eligible(tx: ExecutionTransaction, userId: string, brief: ScopedPromise): Promise<boolean> {
    return !(await principalScopes(tx, userId)).departed && await this.boundary.eligible(tx, userId, brief);
  }

  private async transfer(tx: ExecutionTransaction, by: string, userId: string, reason: "declined" | "departed"): Promise<void> {
    await revokePrincipalScopes(tx, userId, reason === "departed");
    for (const [id, row] of await tx.list<PromiseRecord>("promise")) {
      if (row.assignee !== userId || row.phase === "verified") continue;
      let assignee = null;
      for (const candidate of [...new Set(await this.boundary.candidates(tx, row.brief))].sort()) {
        if (candidate !== userId && await this.eligible(tx, candidate, row.brief)) {
          assignee = candidate;
          break;
        }
      }
      requireExecution(row.revision < Number.MAX_SAFE_INTEGER, "ASSIGNMENT_REVISION_EXHAUSTED");
      await tx.put("promise", id, { ...row, assignee, revision: row.revision + 1, phase: assignee ? "assigned" : "blocked",
        handoffs: [...row.handoffs, { from: userId, to: assignee, at: this.now(), by, reason }] });
    }
  }
}
