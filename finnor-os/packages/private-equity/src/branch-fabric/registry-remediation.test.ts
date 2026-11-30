import { describe, expect, it } from "vitest";
import { BranchFault, Source, type InputArtifact } from "./contracts";
import { assertProgramme, programmeId, programmeRef } from "./registry";

describe("registered programme source binding", () => {
  it("accepts exactly the source's registered programme in the full finite source/programme matrix", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const ref = { owner: "fixture", id, version: "1", contentDigest: "a".repeat(64) };
    const sources = [
      { kind: "public_fixture", fixture: "allocation-abc-v1", parameters: { equity: 1, leverageTenths: 1, reserve: 1 } },
      { kind: "financing_fixture", steps: [{ operation: "submit", target: "C_01", effectId: id }] },
      { kind: "underwriting", investmentCaseId: id, modelVersionId: id, baseRunId: id, worldAt: "2026-01-01T00:00:00Z" },
      { kind: "allocation", allocationRef: ref },
      { kind: "s3", modelRef: ref, context: "fixture", regime: "fixture", horizon: 1, pathsPerMechanism: 1, seed: 0, exposures: {} },
      { kind: "s6_read", obligationRef: ref }, { kind: "p4", derivationId: id, output: "revenue" },
      { kind: "m1", sliceRef: ref }, { kind: "p1", programRef: ref },
    ].map((source) => Source.parse(source));
    for (const programme of ["public-allocation", "underwriting", "allocation", "financing", "s3-kernel", "s6-observation", "p4-finite", "m1-underwriting"] as const) {
      const reference = await programmeRef(programme);
      const kind = programme === "financing" ? "application_fixture" : programme === "s3-kernel" ? "intervention_simulation" : programme === "s6-observation" ? "live_read" : "pure";
      for (const source of sources) {
        const input: InputArtifact = { schema: "finnor.branch-input.v1", tenantId: id, principalId: id, root: { entityType: "pe_deal", entityId: id },
          kind, profile: "TRUSTED_NATIVE_H0", source, programme: reference,
          basis: { workId: id, inputRevision: "1", inputDigest: "a".repeat(64), rightsRevision: 1, validAt: "2026-01-01T00:00:00Z", knowledgeAt: "2026-01-01T00:00:00Z", dependencyDigest: "b".repeat(64) },
          payload: {}, ownerBindings: {}, qualification: "fixture" };
        if (source.kind !== "p1" && programmeId(source.kind) === programme) await expect(assertProgramme(input)).resolves.toBeUndefined();
        else await expect(assertProgramme(input)).rejects.toBeInstanceOf(BranchFault);
      }
    }
  });
});
