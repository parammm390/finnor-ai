import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CapabilityRun } from "../../packages/orchestration/src/capabilities/contracts";
import { executeModalStep } from "../../packages/orchestration/src/capabilities/modal-execution";

const engine = vi.hoisted(() => vi.fn());
vi.mock("@finnor/tools/capabilities/python-runner", async importOriginal => ({
  ...await importOriginal<typeof import("@finnor/tools/capabilities/python-runner")>(),
  runPythonEngine: engine,
}));
vi.mock("../../packages/orchestration/src/capabilities/repository", () => ({
  loadCapabilitySource: async () => Buffer.from("evidence"),
}));

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const code = "print(8)";
const actor = { tenantId: randomUUID(), userId: randomUUID(), role: "owner" as const };
const source = { documentId: randomUUID(), versionId: randomUUID(), mediaType: "text/plain", sizeBytes: 8, sha256: hash("evidence") };
const handle = { provider: "modal", phase: "accepted", sandboxId: "sb-original", imageId: "im-pinned",
  bootstrapSha256: hash("bootstrap"), polls: 0, stage: "executing" };
const run = (remoteState: Record<string, unknown>): CapabilityRun => ({
  id: randomUUID(), tenantId: actor.tenantId, principalId: actor.userId, kind: "modal_execute", status: "RUNNING",
  request: { kind: "modal_execute", code, sources: [{ documentId: source.documentId, versionId: source.versionId }],
    idempotencyKey: randomUUID(), stdin: "", timeoutMs: 30000 }, requestDigest: hash("request"),
  sources: [source], result: null, resultDigest: null, failureCode: null, remoteState,
  deadlineAt: new Date(Date.now()+30000).toISOString(), correlationId: randomUUID(),
});
function completion() {
  return { schema: "finnor.modal-program-result.v1", exitCode: 0, failure: null, stdoutBase64: "OAo=",
    stderrBase64: "", codeSha256: hash(code), candidateUid: 65534, sources: [
      { path: "/tmp/finnor-execution/input/0000.bin", sha256: source.sha256, source: { ...source } },
    ] };
}
const result = (extra = {}) => ({ sandboxId: handle.sandboxId, status: "completed", terminationAcknowledged: true,
  bootstrapExitCode: 0, stdout: JSON.stringify(completion()), ...extra });

beforeEach(() => {
  for (const [key, value] of Object.entries({ FINNOR_MODAL_ENABLED: "1", FINNOR_MODAL_IMAGE_ID: handle.imageId,
    FINNOR_MODAL_APP_NAME: "test", MODAL_TOKEN_SECRET: "fixture", MODAL_TOKEN_ID: "fixture",
    FINNOR_CAPABILITY_PYTHON: "unused" })) vi.stubEnv(key, value);
});
afterEach(() => { engine.mockReset(); vi.unstubAllEnvs(); });

it("creates on demand, sends the frozen input once, yields, then resumes the original sandbox", async () => {
  const ops: string[] = [];
  let polls = 0;
  engine.mockImplementation(async (_, request) => {
    ops.push(request.op);
    switch (request.op) {
      case "probe": return { result: { version: "1.6.2", bootstrapSha256: handle.bootstrapSha256 } };
      case "create": return { result: handle };
      case "supply":
        expect(request.program.sources[0]).toEqual({ source, sha256: source.sha256, bytesBase64: Buffer.from("evidence").toString("base64") });
        return { result: { sandboxId: handle.sandboxId, inputAcknowledged: true } };
      case "poll": return { result: polls++ === 0 ? {status: "running", sandboxId: handle.sandboxId} : result() };
      default: throw Error("Unexpected operation");
    }
  });
  const job = run({});
  const checkpoint = vi.fn(async () => {});
  const first = await executeModalStep(actor, job, checkpoint);
  if (first.status !== "waiting") throw Error("Worker should yield for remote work");
  const resumed = await executeModalStep(actor, { ...job, remoteState: first.remoteState }, checkpoint);
  expect(resumed).toMatchObject({ status: "complete", result: {executionStatus: "PROGRAM_COMPLETED", executionAuthorityGranted: false} });
  expect(ops).toEqual(["probe", "create", "supply", "poll", "poll"]);
  expect(checkpoint).toHaveBeenLastCalledWith(expect.objectContaining({stage: "terminated", terminationAcknowledged: true}), "PROVIDER_ACCEPTED");
});

it.each(["version", "content", "path", "omitted", "wrong code", "base64", "exit", "termination", "sandbox"])(
  "rejects a substituted or incomplete computation (%s)", async fault => {
    const out = completion();
    const evidence = out.sources[0]!;
    if (fault === "version") evidence.source.versionId = randomUUID();
    if (fault === "content") evidence.sha256 = hash("other");
    if (fault === "path") evidence.path = "/tmp/other";
    if (fault === "omitted") out.sources.length = 0;
    if (fault === "wrong code") out.codeSha256 = hash("other");
    if (fault === "base64") out.stdoutBase64 = "bad!";
    engine.mockResolvedValue({ result: result({ stdout: JSON.stringify(out), bootstrapExitCode: fault === "exit" ? 7 : 0,
      terminationAcknowledged: fault !== "termination", sandboxId: fault === "sandbox" ? "sb-other" : handle.sandboxId }) });
    const checkpoint = vi.fn();
    await expect(executeModalStep(actor, run(handle), checkpoint)).rejects.toThrow(/MODAL_/);
    expect(checkpoint).not.toHaveBeenCalled();
  });

it("does not resend input after a lost response or hand input to a changed image", async () => {
  const checkpoint = vi.fn();
  engine.mockResolvedValue({result: {sandboxId: handle.sandboxId, status: "running"}});
  await executeModalStep(actor, run({...handle, stage:"input_may_have_left"}), checkpoint);
  expect(engine.mock.calls.map(c=>c[1].op)).toEqual(["poll"]);
  vi.stubEnv("FINNOR_MODAL_IMAGE_ID", "im-rotated");
  await expect(executeModalStep(actor, run({...handle, stage:"awaiting_input"}), checkpoint))
    .rejects.toThrow("MODAL_IMAGE_CHANGED_BEFORE_INPUT");
  expect(engine).toHaveBeenCalledTimes(1);
});
