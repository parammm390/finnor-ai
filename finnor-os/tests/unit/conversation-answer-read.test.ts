import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { expect, it, vi } from "vitest";
import { assertPrivateAnswerReadAccess } from "../../packages/orchestration/src/conversation-answer-read";

const loadWorld = vi.hoisted(() => vi.fn());
vi.mock("../../packages/private-equity/src/world-state", () => ({ loadPrivateEquityWorldState: loadWorld }));

it("reuses a verified source cut for citations only within the current private answer read", async () => {
  const ctx = { tenantId: randomUUID(), userId: randomUUID(), role: "owner" as const };
  const instant = "2026-01-02T12:00:00Z";
  const pin = {
    tenantId: ctx.tenantId, principalId: ctx.userId, root: { entityType: "deal", entityId: randomUUID() },
    validAt: instant, knowledgeAt: instant, rightsRevision: 3, dependencyDigest: "a".repeat(64), interpretationVersion: "v1",
  };
  const ref = { id: randomUUID(), owner: "ledger", entityType: "deal", revisionId: "3", contentDigest: "b".repeat(64) };
  const view = {
    ...pin, rights: { revision: pin.rightsRevision }, coverage: { canonicalStatus: "COMPLETE", truncated: false },
    claims: [{ knowledgeAt: instant, provenance: [ref] }],
  };
  loadWorld.mockResolvedValue({ beliefView: view });
  const answer = {
    kind: "answer", intent: "pe_world_state", readOnly: true, spokenSummary: "Reviewed",
    readback: { kind: "canonical_analysis", pin },
    evidence: [{ kind: "CANONICAL", ref: ref.id, source: "ledger:deal:3:" + ref.contentDigest, timestamp: instant }],
  };
  const row = { instruction_text: "Review", final_outcome: { kind: "answer", spokenSummary: "Reviewed", answer } };
  const client = { query: async () => ({ rows: [row] }) } as unknown as PoolClient;
  const workId = randomUUID();
  const read = () => assertPrivateAnswerReadAccess(ctx, answer, { workId }, client);
  await expect(read()).resolves.toBeUndefined();
  expect(loadWorld).toHaveBeenCalledTimes(1);

  loadWorld.mockResolvedValueOnce({ beliefView: { ...view, rights: { revision: 4 } } });
  await expect(read()).rejects.toMatchObject({ code: "PE_ENTITY_NOT_FOUND" });
  loadWorld.mockResolvedValueOnce({ beliefView: { ...view, claims: [] } });
  await expect(read()).rejects.toMatchObject({ code: "PE_ENTITY_NOT_FOUND" });
  expect(loadWorld).toHaveBeenCalledTimes(3);
});
