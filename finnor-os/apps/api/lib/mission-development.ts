import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { MissionComputeReader, MissionFrontier } from "@finnor/orchestration";

/** Optional local development source for the signed Work journey. The fixture
 * contains source facts and scenario grants only. All recommendations remain
 * non-executable. Neither the HTTP request nor a model selects the fixture. */
export function developmentMissionReader(): MissionComputeReader | undefined {
  const file = process.env.FINNOR_MISSION_DEVELOPMENT_FACTS;
  if (!file || process.env.NODE_ENV === "production" || process.env.FINNOR_ENVIRONMENT === "production"
    || process.env.FINNOR_P4_PROFILE !== "ordinary_disposable") return;
  return async (_db, cut) => {
    const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await fd.stat();
      if (!stat.isFile() || stat.size > 65_536 || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) return null;
      const bytes = Buffer.alloc(65_537);
      const read = await fd.read(bytes,0,bytes.length,0);
      if (read.bytesRead !== stat.size) return null;
      const data = bytes.subarray(0,read.bytesRead);
      const source = JSON.parse(data.toString("utf8"));
      if (source?.schema !== "finnor.development.mission-compute.v1"
        || source.tenantId !== cut.tenantId || source.principalId !== cut.principalId
        || source.instructionDigest !== cut.instructionDigest || source.policyEpoch !== cut.policyEpoch
        || source.mandateRevision !== cut.mandateRevision || typeof source.companyId !== "string"
        || !Number.isSafeInteger(source.validUntil) || source.validUntil <= Date.now()) return null;
      const frontier: MissionFrontier = source.frontier;
      if (frontier?.unit !== "USD" || !Array.isArray(frontier.currentRights) || !Array.isArray(frontier.routes)
        || !Array.isArray(frontier.knownFacts) || !Array.isArray(frontier.observedKeys)
        || frontier.routes.some(route => route.kind === "buyer_test" && !route.requiredRight)) return null;
      const digest = createHash("sha256").update(data).digest("hex");
      return { frontier, parent: {
        tenantId: cut.tenantId, principalId: cut.principalId, companyId: source.companyId,
        workId: cut.workId, workInputId: cut.workInputId, policyEpoch: cut.policyEpoch,
        mandateRevision: cut.mandateRevision, budgetParent: cut.objectiveLoopId,
        evidenceVersions: { development: digest, instruction: cut.instructionDigest },
        deadlineAt: Math.min(cut.deadlineAt,source.validUntil),
      }};
    } finally { await fd.close(); }
  };
}
