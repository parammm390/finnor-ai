import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BusinessEffectSet } from "@finnor/shared-types";
import { recordBusinessEffectOutcome } from "../../packages/orchestration/src/compiler";

const { execute, read, update } = vi.hoisted(() => ({ execute: vi.fn(), read: vi.fn(), update: vi.fn() }));
vi.mock("@finnor/db", async importOriginal => {
  const db = await importOriginal<typeof import("@finnor/db")>();
  return {
    ...db,
    withTenant: async (_tenantId: string, run: (tx: unknown) => unknown) => run({
      execute,
      select: () => ({ from: (table: unknown) => ({ where: () => {
        const rows = Promise.resolve(read(table));
        return Object.assign(rows, { limit: () => rows, orderBy: () => ({ limit: () => rows }) });
      } }) }),
      update: () => ({ set: update }),
    }),
  };
});

const effect: BusinessEffectSet = {
  id: "00000000-0000-4000-8000-000000000010",
  schemaVersion: 1,
  mode: "consequential",
  source: { domainActionId: "00000000-0000-4000-8000-000000000011", actionType: "prepare_ic_recommendation", workId: null, objectiveStepId: null },
  semanticHash: "semantic",
  scopeHash: "scope",
  operation: { name: "prepare_ic_recommendation", class: "internal_write", external: false },
  targets: [], bindings: [], before: [], preconditions: [],
  delta: { operation: "prepare_ic_recommendation", values: { expectedCaseVersion: 17, dealId: "deal", icCaseId: "case", memoId: "memo", underwritingRunId: "run" } },
  expected: { observation: "canonical_state", state: { exists: true } },
  exposure: null,
  authority: { capability: "prepare_ic_recommendation", risk: "medium", policyId: null, policyVersion: null },
  approval: { required: true, typedConfirmation: false, summary: "Prepare a diligence recommendation" },
  reversibility: { classification: "unknown_provider_dependent", compensationCapability: null },
  uncertainty: { unknownOutcome: "reconcile_before_retry", stalePrecondition: "block_and_recompile" },
  provenance: { compiler: "finnor_effect_compiler", compilerVersion: 1, compiledAt: "2026-01-01T00:00:00.000Z", replacementForEffectId: null, compensationForEffectId: null },
};
const observed = {
  id: "canonical-recommendation", dealId: "deal", icCaseId: "case", memoId: "memo", underwritingRunId: "run",
  caseVersion: 20, revision: 2, outcome: "CONTINUE_DILIGENCE", sourceCount: 2, exactRunSource: true,
};

describe("IC recommendation after-state observation", () => {
  beforeEach(async () => {
    const { businessEffects } = await import("@finnor/db");
    execute.mockReset();
    read.mockImplementation(table => table === businessEffects ? [{
      effect, semanticHash: effect.semanticHash, scopeHash: effect.scopeHash, domainActionId: effect.source.domainActionId,
    }] : []);
    update.mockImplementation(values => ({ where: () => ({ returning: async () => [{ verification: values.verification }] }) }));
  });

  it("verifies committed canonical state, not the executor-returned identity", async () => {
    execute.mockResolvedValueOnce({ rows: [observed] }).mockResolvedValueOnce({ rows: [] });
    await expect(recordBusinessEffectOutcome("tenant", effect, { status: "success", output: { id: "executor-claim" } }))
      .resolves.toMatchObject({ state: "verified", observed });
  });

  it.each([{ caseVersion: 21 }, { memoId: "different-memo" }, { exactRunSource: false }])(
    "refuses a mismatched committed recommendation (%j)", async mismatch => {
      execute.mockResolvedValueOnce({ rows: [{ ...observed, ...mismatch }] }).mockResolvedValueOnce({ rows: [] });
      await expect(recordBusinessEffectOutcome("tenant", effect, { status: "success", output: observed }))
        .resolves.toMatchObject({ state: "divergent" });
    },
  );
});
