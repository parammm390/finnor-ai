import { describe, expect, it } from "vitest";
import { UnderwritingResponsibilityCommand, underwritingDispatchStatus } from "../../packages/orchestration/src/underwriting-responsibility";

describe("underwriting responsibility boundary", () => {
  const original = {
    state: "active" as const, revision: 2, boundRevision: 2, ownerCurrent: true,
    now: new Date("2026-01-01T00:00:00.000Z"), deadlineAt: new Date("2026-01-01T00:00:00.001Z"),
  };

  it("only dispatches the active, unexpired revision for its current owner", () => {
    expect(underwritingDispatchStatus(original)).toBe("eligible");
    expect(underwritingDispatchStatus({ ...original, state: "paused" })).toBe("paused");
    expect(underwritingDispatchStatus({ ...original, deadlineAt: original.now, state: "paused" })).toBe("expired");
    expect(underwritingDispatchStatus({ ...original, state: "revoked" })).toBe("revoked");
    expect(underwritingDispatchStatus({ ...original, ownerCurrent: false })).toBe("owner_changed");
    expect(underwritingDispatchStatus({ ...original, boundRevision: 1 })).toBe("superseded");
  });

  it("does not accept caller-authorized effects or fabricated source hashes", () => {
    const id = "00000000-0000-4000-8000-000000000001";
    expect(UnderwritingResponsibilityCommand.safeParse({ command: "create", baselineRunId: id, deadlineSeconds: 60, grants: ["write"] }).success).toBe(false);
    expect(UnderwritingResponsibilityCommand.safeParse({ command: "trigger", responsibilityId: id, sourceRunId: id, inputHash: "fabricated" }).success).toBe(false);
  });
});
