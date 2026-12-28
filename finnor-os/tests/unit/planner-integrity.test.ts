import { once } from "node:events";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { it, expect } from "vitest";
import { z } from "zod";
import { PluginRegistry, planningCapabilitiesForVertical } from "../../packages/orchestration/src/plugin-registry";

it("rehashes changed bytes even at constant size and mtime and rejects substituted parents", async () => {
  const root = await mkdtemp(join(tmpdir(), "planner-integrity-"));
  const folder = join(root, "packages/orchestration/src/capabilities");
  await mkdir(folder, { recursive: true });
  const module = join(folder, "planner-integrity.mjs");
  await copyFile(
    new URL("../../packages/orchestration/src/capabilities/planner-integrity.mjs", import.meta.url),
    module,
  );
  const worker = new Worker(module, { env: {}, execArgv: [] });
  try {
    const file = "area/source",
      target = join(root, file);
    await mkdir(join(root, "area"));
    await writeFile(target, "safe");
    const original = await stat(target);
    let next = 0;
    const check = async (expected: boolean) => {
      const id = ++next;
      const message = once(worker, "message");
      worker.postMessage({
        id,
        sources: [{ file, bytes: 4, sha256: createHash("sha256").update("safe").digest("hex") }],
      });
      expect(await message).toEqual([{ id, ok: expected }]);
    };
    await check(true);
    await writeFile(target, "fake");
    await utimes(target, original.atime, original.mtime);
    await check(false);
    await writeFile(target, "safe");
    await check(true);
    await rename(join(root, "area"), join(root, "other"));
    await symlink(join(root, "other"), join(root, "area"), "dir");
    await check(false);
  } finally {
    await worker.terminate();
    await rm(root, { recursive: true, force: true });
  }
});

it("copies structural reference fields and reflects a replacement schema on the next plan", () => {
  const registry = new PluginRegistry();
  const payloadSchemas: Record<string, z.ZodType> = {
    create_task: z.object({ recordId: z.string(), title: z.string() }),
  };
  const unreachable = (): never => {
    throw Error("Unexpected call during reflection");
  };
  registry.register({
    name: "local",
    actionTypes: ["create_task"],
    payloadSchemas,
    canHandle: (action) => action === "create_task",
    validate: unreachable,
    draft: unreachable,
    execute: unreachable,
  });
  const read = () =>
    planningCapabilitiesForVertical(registry, "private_equity").find((p) => p.capability === "create_task")!
      .requiredReferences;
  expect(read()).toEqual(["recordId"]);
  read().push("inventedId");
  expect(read()).toEqual(["recordId"]);
  payloadSchemas.create_task = z.object({ otherRef: z.string() });
  expect(read()).toEqual(["otherRef"]);
});
