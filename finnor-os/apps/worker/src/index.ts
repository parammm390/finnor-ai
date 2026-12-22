// Both invocations use the same worker command and runtime image.
import "dotenv/config";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

export { ACTIVE_SCHEDULED_SCANS } from "./scheduled-scans";

const entry = process.argv[1] ?? "";
const isMain = entry.endsWith("index.ts") || entry.endsWith("index.js");
const drainHeavy = isMain && process.argv.includes("--drain-heavy", 2);
const installed = isMain && !drainHeavy && process.env.FINNOR_COMPILED_WORKER === "1";
const persistent = drainHeavy || installed ? null : await import("./persistent-worker");

export function createWorker() {
  if (!persistent) throw new Error("The bounded worker owns its own queue");
  return persistent.createWorker();
}

if (isMain) {
  try {
    const compiled = new URL("../dist/bounded-runtime/worker.js", import.meta.url);
    if (installed) {
      const entry = createRequire(import.meta.url)("../dist/persistent-runtime/worker.js") as typeof import("./persistent-entry");
      await entry.runPersistentEntry();
    } else if (drainHeavy && existsSync(compiled)) {
      const entry = createRequire(import.meta.url)(fileURLToPath(compiled)) as typeof import("./bounded-entry");
      await entry.runBoundedEntry();
    } else {
      const { prepareWorker } = await import("./startup");
      const startup = await prepareWorker(drainHeavy);
      if (persistent) persistent.runPersistentWorker(startup);
      else await (await import("./heavy-drain")).runHeavyDrain(startup);
    }
  } catch (error) {
    console.error("[worker] refused to boot: runtime configuration or managed secrets validation failed",
      error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
