// The image installs a compiled copy of this entry alongside the source worker.
import "dotenv/config";
import { runHeavyDrain } from "./heavy-drain";
import { prepareWorker } from "./startup";
export { heavyJobLoaders } from "./heavy-job-handlers";

export async function runBoundedEntry() {
  if (!process.argv.includes("--drain-heavy", 2)) {
    throw new Error("The bounded worker entry requires --drain-heavy");
  }
  await runHeavyDrain(await prepareWorker(true));
}

if (require.main === module) {
  void runBoundedEntry().catch((error) => {
    console.error("[worker] refused to boot: runtime configuration or managed secrets validation failed",
      error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
