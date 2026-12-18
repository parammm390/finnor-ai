import { expect, it, vi } from "vitest";
import { createFinancialEvidenceBatch } from "@finnor/private-equity/src/document-financial-review";
import { readCommercialReview } from "../../packages/orchestration/src/commercial-review";
import { readCommercialFinancingReview } from "../../packages/orchestration/src/commercial-financing-review";

vi.mock("@finnor/private-equity/src/document-financial-review", () => ({ createFinancialEvidenceBatch: vi.fn() }));
vi.mock("../../packages/orchestration/src/commercial-review", () => ({ readCommercialReview: vi.fn() }));

it("does not read the evidence Work when the owner-pinned mandate input has been replaced", async () => {
  const ctx = { tenantId: "tenant", employeeId: "owner", userId: "owner", role: "owner" } as const;
  type Link = NonNullable<Awaited<ReturnType<Parameters<typeof readCommercialFinancingReview>[2]["readPinnedLink"]>>>;
  const deadline = Date.now() + 60_000;
  const link = { mandate: { tenantId: ctx.tenantId, principalId: ctx.employeeId, workId: "active", workInputId: "old",
    decisionId: "decision", rightsRevision: 4, evidenceWorkId: "completed", originalDeadline: deadline,
    optionDeadline: deadline, expires: deadline }, pins: {} } as Link;
  vi.mocked(readCommercialReview).mockResolvedValue({ workInputId: "replacement", decisionDigest: "decision",
    authorityRevision: 4, deadlineAt: new Date(deadline).toISOString() } as NonNullable<Awaited<ReturnType<typeof readCommercialReview>>>);
  await expect(readCommercialFinancingReview(ctx, "active", {
    readPinnedLink: async () => link, term: () => null,
    coverage: { authenticate: async () => null, enumerate: async () => null },
  })).resolves.toBeNull();
  expect(createFinancialEvidenceBatch).not.toHaveBeenCalled();
});
