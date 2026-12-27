import { createRequire } from "node:module";
import { registerProvider, type LLMProvider } from "../../packages/tools/src/llm";
import { closePool, PRODUCTION_JOB_CONTRACTS } from "../../packages/db/index";
import { JobQueue, type JobHandler } from "../../apps/worker/src/queue";
import { compactEmployeeConversationJob } from "../../apps/worker/src/handlers/compact-employee-conversation";
import { captureMemoryProvider, publishCrashMarker } from "./fixtures.mjs";

const persistent = process.argv[3] === "--persistent";
type Fault = "reject" | "pause" | "pause-error" | "expire" | "pressure" | undefined;
let fault: Fault, resume: (() => void) | undefined;
let claim: { jobId: string; deliveryId: string } | undefined;
const prompts: Array<{ system: string; user: string; maxOutputTokens?: number }> = [];
const pause = () => new Promise<void>(resolve => {
  resume = resolve;
  process.send!({ event: "admitted", claim });
});
const provider = (): LLMProvider => {
  const transport = captureMemoryProvider();
  if (!persistent) return transport;
  return { ...transport, contextWindowTokens: Number(process.argv[4]), async complete(options) {
    if (options.purpose !== "planning") return transport.complete(options);
    prompts.push({ system: options.system, user: options.user, maxOutputTokens: options.maxOutputTokens });
    const mode = fault;
    if (mode === "pause" || mode === "pause-error") {
      await pause();
      if (mode === "pause-error") throw new Error("Delayed provider failure");
    }
    if (mode === "pressure") {
      // Use the worker's disposable pool and its real checkout timeout.
      // Always return every client, including an unexpected extra checkout.
      const pool = (await import("../../packages/db/index")).getPool();
      const held = [];
      try {
        for (let i = 0; i < pool.options.max; i++) held.push(await pool.connect());
        if (pool.idleCount || pool.waitingCount) throw new Error("Unexpected concurrent pool user");
        held.push(await pool.connect());
        throw new Error("Expected an exhausted connection pool");
      } finally {
        for (const client of held) client.release();
      }
    }
    if (mode === "reject") {
      // The original malformed proposal. Its rejection and backoff must be visible.
      const criteria = JSON.parse(options.user).goal.criteria as { id: string }[];
      return JSON.stringify({ candidates: [{ version: 1, candidateKey: "invalid", nodes: [
        { key: "ask", kind: "action", actionType: "clarification_request", payload: { question: "Which source?" }, supports: criteria.map(c => c.id) },
        ...criteria.map((c, i) => ({ key: "check_" + i, kind: "check", criterionId: c.id, dependsOn: ["ask"] })),
      ] }] });
    }
    if (JSON.parse(options.user).mission?.capacity && options.system.includes('{"abstain":true}')) {
      return JSON.stringify({ abstain: true });
    }
    return transport.complete(options);
  } };
};
registerProvider("memory-e2e-capture", provider);
createRequire(import.meta.url)("../../packages/tools/src/llm.ts").registerProvider("memory-e2e-capture", provider);
const objective = process.argv[2]?.startsWith("objective");
// Only the compaction crash fixture needs a short lease. Planner workers use
// the native queue configuration, including its normal heartbeat cadence.
const crash = !objective && (process.env.FINNOR_MEMORY_BEFORE_PUBLICATION_MARKER || process.env.FINNOR_MEMORY_AFTER_PUBLICATION_MARKER);
const queue = new JobQueue("memory-e2e:" + process.pid, crash ? 3 : undefined, objective ? "INTERACTIVE" : "BACKGROUND");
function registerObjective(handler: JobHandler) {
  queue.register("run_objective_iteration", async (payload, execution) => {
    if (!execution) throw new Error("Missing physical delivery");
    claim = { jobId: execution.jobId, deliveryId: execution.deliveryAttemptId };
    await handler(payload, execution);
    if (fault === "expire") await pause();
  }, PRODUCTION_JOB_CONTRACTS.run_objective_iteration);
}
if (process.argv[2] === "objective-compat") {
  const { FinnorOrchestrator } = await import("../../packages/orchestration/src/index");
  const { LLMObjectiveDecisionPlanner } = await import("../../packages/orchestration/src/objective-loop");
  const orchestrator = new FinnorOrchestrator({ objectiveDecisionPlanner: new LLMObjectiveDecisionPlanner(provider()) });
  registerObjective(async payload => {
    const tenantId = String(payload.tenantId ?? ""), workId = String(payload.workId ?? ""), objectiveLoopId = String(payload.objectiveLoopId ?? "");
    if (!tenantId || !workId || !objectiveLoopId) throw new Error("Objective fixture requires exact durable binding");
    await orchestrator.runObjectiveIteration({ tenantId, workId, objectiveLoopId, expectedRevision: Number(payload.expectedRevision), expectedStepNumber: Number(payload.expectedStepNumber), deferToWorkforceJob: true });
  });
} else if (objective) {
  const { runObjectiveIteration } = await import("../../apps/worker/src/handlers/run-objective-iteration");
  registerObjective(runObjectiveIteration);
}
else queue.register("compact_employee_conversation_v1", async (payload, execution) => {
  if (!execution) throw new Error("Missing compaction delivery");
  claim = { jobId: execution.jobId, deliveryId: execution.deliveryAttemptId };
  await compactEmployeeConversationJob(payload, execution);
  if (process.env.FINNOR_MEMORY_AFTER_PUBLICATION_MARKER) {
    await publishCrashMarker(process.env.FINNOR_MEMORY_AFTER_PUBLICATION_MARKER, "after_publication_before_ack");
    await new Promise(() => undefined);
  }
}, PRODUCTION_JOB_CONTRACTS.compact_employee_conversation_v1);
try {
  await queue.recoverExpiredRunningJobs();
  if (persistent && process.send) {
    // Keep the same handler, provider instance and worker pool across many
    // signed redirects. No Work payload or authority arrives over IPC.
    await new Promise<void>((done, fail) => {
      let busy = false;
      process.on("disconnect", done);
      process.on("message", async (message: { command: "tick" | "resume" | "recover"; fault?: Fault }) => {
        if (message.command === "resume" && resume) {
          const release = resume;
          resume = undefined;
          release();
          return;
        }
        if (message.command === "recover" && !busy) {
          busy = true;
          try {
            const count = await queue.recoverExpiredRunningJobs();
            busy = false;
            process.send!({ event: "recovered", count });
          } catch (error) { fail(error); }
          return;
        }
        if (message.command !== "tick" || busy) return fail(new Error("Unexpected worker command"));
        busy = true;
        fault = message.fault;
        prompts.length = 0;
        claim = undefined;
        try {
          const worked = await queue.tick();
          busy = false;
          process.send!({ event: "tick", worked, claim, prompts });
        } catch (error) { fail(error); }
      });
      process.send!({ event: "ready", pid: process.pid });
    });
  } else {
    const worked = await queue.tick();
    process.stdout.write(JSON.stringify({ pid: process.pid, worked, claim }) + "\n");
  }
} finally { await closePool(); }
