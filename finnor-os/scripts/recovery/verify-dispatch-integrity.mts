/** From finnor-os: node --import=tsx scripts/recovery/verify-dispatch-integrity.mts
 * --output <directory>. No external database or credentials are required. */
import { verifyIntegrityRegressions } from "./run-integrity-regressions.mjs";

await verifyIntegrityRegressions({
  name: "dispatch",
  qualification: "REAL_DISPOSABLE_POSTGRES_OWNERSHIP_FENCE_NATIVE_QUEUE_AND_PROVIDER_EFFECT_PROTOCOL_REGRESSIONS",
  suites: [
    { path: "tests/integration/recovery-authority.test.ts", expected: 21 },
    { path: "tests/integration/recovery-queue.test.ts", expected: 4 },
    { path: "tests/integration/queue.test.ts", expected: 11 },
    { path: "tests/integration/scope2-effect-protocol.test.ts", expected: 6 },
  ],
  sources: ["packages/db/backup.ts", "packages/db/recovery-authority.ts", "packages/db/index.ts", "apps/worker/src/queue.ts"],
});
