import type { ProductionJobType } from "./job-contracts";
import type { JobHandlerLoader } from "./queue";

// One handler binding for both the persistent and bounded HEAVY worker.
export const heavyJobLoaders = [
  ["run_capability_provider_v1", async () =>
    (await import("./handlers/run-capability-provider")).runCapabilityProvider],
  ["discover_uniform_algorithm_v1", async () =>
    (await import("../../../packages/private-equity/src/uniform-algorithms/worker")).discoverUniformAlgorithmJob],
  ["run_branch_fabric_v1", async () => {
    const { handleBranch } = await import("@finnor/private-equity/src/branch-fabric/worker");
    return (payload, execution) => handleBranch(payload, execution!);
  }],
  ["prove_exact_execution_v1", async () =>
    (await import("@finnor/private-equity/src/project-z/z4-execution-proof/worker")).runExecutionProofJob],
  ["purge_retention", async () =>
    (await import("./handlers/purge-retention")).purgeRetention],
  ["run_computer_task", async () =>
    (await import("./handlers/run-computer-task")).runComputerTask],
  ["materialize_artifact_version", async () =>
    (await import("./handlers/materialize-artifact-version")).materializeArtifactVersion],
] as const satisfies readonly (readonly [ProductionJobType, JobHandlerLoader])[];
