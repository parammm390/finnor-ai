import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { createDocument, appendDocumentVersion } from "@finnor/data-platform";
import { createDefaultPluginRegistry, LLMPlanner } from "@finnor/orchestration";
import { database, tenantId, userId, actor, nativeInput } from "./planner-native-fixture";
import { selectPlanRevision, PlanCompilationError } from "../../packages/orchestration/src/plan-runtime";
import { changePlannerActivation } from "../../packages/orchestration/src/capabilities/planner-activation";
import { checkAnalysisQualification } from "../../packages/orchestration/src/capabilities/analysis-evaluation";
import { readCapabilityRun } from "../../packages/orchestration/src/capabilities/repository";
import { JobQueue } from "../../apps/worker/src/queue";
import { PRODUCTION_JOB_CONTRACTS } from "../../apps/worker/src/job-contracts";
import { runCapabilityProvider } from "../../apps/worker/src/handlers/run-capability-provider";

// Same native planner, same fallback and the same input for both arms. This
// provider knows neither the computed answers nor the held-out documents.
export const planner = new LLMPlanner(createDefaultPluginRegistry(), {
  name: "offline-clarification",
  async complete({ user }) {
    const { goal } = JSON.parse(user);
    const ids = goal.criteria.map((item: { id: string }) => item.id);
    return JSON.stringify({
      candidates: [
        {
          version: 1,
          candidateKey: "ask",
          nodes: [
            {
              kind: "action",
              key: "ask",
              actionType: "clarification_request",
              supports: ids,
              payload: { question: "Which calculation is approved?", missingFields: ["method"] },
            },
            ...ids.map((criterionId: string, i: number) => ({
              kind: "check",
              key: "check_" + i,
              criterionId,
              dependsOn: ["ask"],
            })),
          ],
        },
      ],
    });
  },
});

export async function document(data: unknown) {
  const doc = await database.db.withTenant(
    tenantId,
    async (db) => {
      const { documentId } = await createDocument(db, {
        tenantId,
        kind: "tabular_evidence",
        title: "Analysis records",
        provenance: { sourceSystem: "manual_upload", createdBy: userId },
      });
      await appendDocumentVersion(db, {
        tenantId,
        documentId,
        origin: "manual_upload",
        actor: userId,
        format: "unknown",
        head: { kind: "current", key: "default", expectedVersionId: null },
        mediaType: "application/json",
        bytes: Buffer.from(JSON.stringify(data)),
      });
      return documentId;
    },
    userId,
  );
  return doc;
}
export async function prepare(text: string, data: unknown) {
  return nativeInput(text, await document(data), planner, false);
}

export let revision = 0;
export const report = (value: unknown) => {
  if (process.env.CENTROPY_FIXTURE_REPORT === "1")
    appendFileSync(join(tmpdir(), "centropy-transfer.ndjson"), JSON.stringify(value) + "\n");
};

export async function admit(text: string, data: unknown, contradict = false) {
  const start = performance.now();
  const input = await prepare(text, data);
  const planning = await input.plan();
  expect(
    planning.compilation.methodDecision,
    JSON.stringify([planning.compilation.selected?.candidateKey, planning.snapshot.sourceHealth]),
  ).toMatchObject({ reason: "ANALYSIS_OPERATION_UNAVAILABLE" });
  const error = await selectPlanRevision({ planning, tenantContext: actor, ...input.binding }).catch((e) => e);
  expect(error, String(error)).toBeInstanceOf(PlanCompilationError);
  expect(error.discoveryRunId).toBeTruthy();
  const worker = new JobQueue("transfer:" + randomUUID(), 60, "HEAVY");
  worker.register(
    "run_capability_provider_v1",
    runCapabilityProvider,
    PRODUCTION_JOB_CONTRACTS.run_capability_provider_v1,
  );
  expect(await worker.tick()).toBe(true);
  const run = await readCapabilityRun(actor, error.discoveryRunId);
  if (contradict) {
    expect(run?.status, JSON.stringify([run?.failureCode, run?.remoteState])).toBe("FAILED");
    expect(run?.failureCode).toBe("ANALYSIS_INDEPENDENT_LABEL_MISMATCH");
    expect(run?.result).toBeNull();
    await expect(
      changePlannerActivation(actor, {
        operation: "activate",
        expectedRevision: revision,
        idempotencyKey: randomUUID(),
        reviewNote: "Confirm a failed holdout prevents activation.",
        runId: run!.id,
        reviewedResultDigest: run!.resultDigest ?? "0".repeat(64),
      }),
    ).rejects.toThrow();
    report({ kind: "negative", text, status: run?.status, code: run?.failureCode });
    return;
  }
  expect(run?.status, JSON.stringify([run?.failureCode, run?.remoteState])).toBe("SUCCEEDED");
  expect(run!.result?.holdout, JSON.stringify(run!.result?.observations)).toMatchObject({ candidate: 1, baseline: 0 });
  const proof = checkAnalysisQualification(run!, planning.snapshot.authority.revision!);
  expect((await input.plan()).compilation.selected).toBeNull();
  const review = {
    operation: "activate",
    expectedRevision: revision,
    idempotencyKey: randomUUID(),
    reviewNote: "Reviewed exact synthetic output, source and counterexamples.",
    runId: run!.id,
    reviewedResultDigest: run!.resultDigest,
  };
  const reviewStarted = performance.now();
  await changePlannerActivation(actor, review);
  revision++;
  report({
    kind: "admission",
    text,
    trainingInput: data,
    revision,
    ms: performance.now() - start,
    activationMs: performance.now() - reviewStarted,
    runId: run!.id,
    result: run!.result,
    version: proof.candidate.version,
  });
}
