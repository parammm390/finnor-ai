import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import { describeLLMRoute } from "@finnor/tools/llm";
import { CapabilityEngineError } from "@finnor/tools/capabilities/python-runner";
import { z } from "zod";
import { replayLimits } from "./planner-replay-limits";
import { capabilityDigest } from "./policy";

const manifestSchema = z
  .object({
    schema: z.literal("finnor.planner-replay-source-manifest.v1"),
    roots: z.array(z.string()),
    sources: z
      .array(
        z
          .object({
            file: z
              .string()
              .refine(
                (file) =>
                  !/[\\\x00]/.test(file) &&
                  !file.split("/").some((segment) => ["", ".", "..", "node_modules"].includes(segment)),
              ),
            bytes: z
              .number()
              .int()
              .nonnegative()
              .max(replayLimits.sourceBytes),
            sha256: z.string().regex(/^[a-f0-9]{64}$/),
          })
          .strict(),
      )
      .min(1)
      .max(replayLimits.files),
  })
  .strict();

function stale(): never {
  throw new CapabilityEngineError("GEPA_PLANNER_REPLAY_MANIFEST_STALE");
}
function limit(): never {
  throw new CapabilityEngineError("GEPA_PLANNER_REPLAY_MANIFEST_LIMIT_EXCEEDED");
}

// Only the decoding of identical manifest bytes is reusable. Even a warm
// dispatch hashes every source again, including files with restored mtimes.
function parseRelease(raw: string) {
  const manifest = manifestSchema.parse(JSON.parse(raw));
  const { sources } = manifest;
  if (
    new Set(sources.map((s) => s.file)).size !== sources.length ||
    sources.reduce((sum, s) => sum + s.bytes, 0) > replayLimits.sourceBytes
  )
    limit();
  return { raw, manifestDigest: capabilityDigest(manifest), sources };
}
let previous: ReturnType<typeof parseRelease> | undefined;
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const verifier = new URL("./planner-integrity.mjs", import.meta.url);
type Release = ReturnType<typeof parseRelease>;

function readManifest() {
  const fd = openSync(new URL("./planner-replay-manifest.json", import.meta.url), flags);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > replayLimits.manifestBytes) limit();
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

// A bounded queue keeps filesystem stalls off the planner event loop.
// Concurrent callers never share a verification or another caller's result.
let sequence = 0;
let active: IntegrityQueue | undefined;
class IntegrityQueue {
  private readonly workers: Worker[] = [];
  private readonly pending = new Map<number, (valid: boolean, expired?: boolean) => void>();
  private stopped = false;
  constructor(readonly implementation: string) {
    // One core stays available for the planner on smaller machines.
    const lanes = availableParallelism() >= 3 ? 2 : 1;
    try {
      for (let i = 0; i < lanes; i++) {
        const worker = new Worker(verifier, { env: {}, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 32 } });
        this.workers.push(worker);
        worker.on("message", ({ id, ok }) => this.pending.get(id)?.(ok === true));
        worker.on("error", () => this.stop());
        worker.on("exit", () => this.stop());
      }
    } catch (error) {
      this.stop();
      throw error;
    }
  }
  stop(expired = false) {
    if (this.stopped) return;
    this.stopped = true;
    if (active === this) active = undefined;
    for (const finish of this.pending.values()) finish(false, expired);
    for (const worker of this.workers) if (worker.threadId !== -1) void worker.terminate();
  }
  verify(release: Release, deadline: number) {
    if (this.pending.size >= 8) limit();
    const id = ++sequence;
    for (const worker of this.workers) worker.ref();
    let remaining = this.workers.length;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => this.stop(true), Math.max(1, deadline - performance.now()));
      this.pending.set(id, (valid, expired) => {
        if (valid && --remaining > 0) return;
        clearTimeout(timer);
        this.pending.delete(id);
        if (!this.pending.size) for (const worker of this.workers) worker.unref();
        if (expired || performance.now() >= deadline)
          reject(new CapabilityEngineError("GEPA_PLANNER_REPLAY_MANIFEST_DEADLINE_EXCEEDED"));
        else if (!valid) reject(new CapabilityEngineError("GEPA_PLANNER_REPLAY_MANIFEST_STALE"));
        else resolve();
      });
      try {
        this.workers.forEach((worker, index) =>
          worker.postMessage({
            id,
            sources:
              this.workers.length === 1
                ? release.sources
                : release.sources.filter((_, i) => i % this.workers.length === index),
          }),
        );
      } catch {
        this.stop();
      }
    });
  }
}

async function readEnvironment() {
  const deadline = performance.now() + 5000;
  const raw = readManifest();
  const release = previous?.raw === raw ? previous : (previous = parseRelease(raw));
  const implementation = release.sources.find(
    (s) => s.file === "packages/orchestration/src/capabilities/planner-integrity.mjs",
  );
  if (!implementation || implementation.bytes > 16384) stale();
  if (active?.implementation !== implementation.sha256) {
    active?.stop();
    const fd = openSync(verifier, flags);
    try {
      const stat = fstatSync(fd);
      if (
        !stat.isFile() ||
        stat.size !== implementation.bytes ||
        createHash("sha256").update(readFileSync(fd)).digest("hex") !== implementation.sha256
      )
        stale();
    } finally {
      closeSync(fd);
    }
    active = new IntegrityQueue(implementation.sha256);
  }
  await active.verify(release, deadline);
  if (readManifest() !== raw) stale();
  return {
    schema: "finnor.planner-candidate-environment.v2",
    manifestDigest: release.manifestDigest,
    sources: release.sources,
    route: describeLLMRoute("planning", "background"),
    node: process.version,
  };
}

export async function plannerCandidateEnvironment() {
  const environment = await readEnvironment();
  return { ...environment, sources: environment.sources.map((source) => ({ ...source })) };
}
// The canonical encoding of the same release manifest is expensive.
// Reuse just that deterministic value, after a fresh complete byte scan,
// route resolution and comparison on every call.
let lastEncoding: { manifest: string; route: string; value: string } | undefined;
export async function plannerCandidateEnvironmentDigest() {
  const current = await readEnvironment();
  const route = capabilityDigest({ schema: current.schema, route: current.route, node: current.node });
  if (lastEncoding?.manifest === current.manifestDigest && route === lastEncoding.route) return lastEncoding.value;
  const value = capabilityDigest(current);
  lastEncoding = { manifest: current.manifestDigest, route, value };
  return value;
}
