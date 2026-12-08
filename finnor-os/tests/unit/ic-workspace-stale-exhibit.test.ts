import { beforeEach, describe, expect, it, vi } from "vitest";
import { getIcWorkspace, recordIcVote } from "../../packages/private-equity/src/ic-repository";
import { PeDomainError, type PeMutationContext } from "../../packages/private-equity/src/types";

const { query, checkEvidence } = vi.hoisted(() => ({ query: vi.fn(), checkEvidence: vi.fn() }));
vi.mock("../../packages/private-equity/src/repository", async (importOriginal) => ({
  ...await importOriginal<object>(),
  peTransaction: (_ctx: unknown, read: (db: unknown, client: { query: typeof query }) => unknown) => read(undefined, { query }),
}));
vi.mock("../../packages/private-equity/src/evidence-execution/consumer", async (importOriginal) => ({
  ...await importOriginal<object>(),
  assertEvidenceRunTransactionCurrent: checkEvidence,
}));

const caseId = "00000000-0000-4000-8000-000000000001";
const runId = "00000000-0000-4000-8000-000000000002";
const owner = "00000000-0000-4000-8000-000000000003";
const ctx: PeMutationContext = { auth: { tenantId: "00000000-0000-4000-8000-000000000004", userId: owner, employeeId: owner, role: "owner" } };
const at = "2026-09-10T12:00:00.000Z";
const policy = {
  schemaVersion: "pe-ic-policy.v1", quorum: { kind: "MIN_COUNT", minimum: 1 }, threshold: { kind: "SIMPLE_MAJORITY" },
  abstentionsCountForQuorum: true, deferralsCountForQuorum: false, abstentionsCountAsNonApprove: true,
  deferralsCountAsNonApprove: true, memoChange: "REQUIRE_REVOTE", underwritingRunChange: "REQUIRE_NEW_RECOMMENDATION",
  requiredQuestionWaiverAllowed: true, conditionWaiverAllowed: true, allowedPrimaryRunValidities: ["VALID"],
};
const digest = `sha256:${"a".repeat(64)}`;
const row = {
  id: runId, model_version_id: "model", result_hash: digest, model_semantic_hash: digest, input_hash: digest,
  world_at: at, computed_at: at, status: "SUCCEEDED", validity: "VALID", checks: [{ passed: true }],
};

function mockWorkspace(run = row) {
  query.mockImplementation(async (sql: string) => {
    const rows = sql.includes("entity_type='pe_ic_case'") ? [{ hash_valid: true, snapshot: { id: caseId, state: "VOTING", primary_underwriting_run_id: runId, investment_case_id: "investment", committee_config_version_id: "config" } }]
      : sql.includes("entity_type='pe_investment_case'") ? [{ hash_valid: true, snapshot: { id: "investment" } }]
      : sql.includes("pe_ic_committee_config_versions") ? [{ policy_snapshot: policy }]
      : sql.includes("pe_ic_committee_membership_versions") ? [{ employee_id: owner, member_role: "CHAIR", chair: true, voting_eligible: true, effective_from: at }]
      : sql.includes("underwriting_runs") ? [run]
      : [];
    return { rows };
  });
}

describe("IC workspace with a superseded cited exhibit", () => {
  const request = { icCaseId: caseId, asOf: at };
  const inspection = { ...request, allowSupersededExhibit: true };
  beforeEach(() => {
    mockWorkspace();
    checkEvidence.mockRejectedValue(new PeDomainError("ENTRY_SOURCE_SUPERSEDED", "A cited exhibit changed."));
  });

  it("retains the pin for inspection without allowing an eligible voter to act", async () => {
    const stale = await getIcWorkspace(ctx, inspection);
    expect(stale).toMatchObject({
      case: { id: caseId, primaryUnderwritingRunId: runId },
      underwriting: { run: { id: runId, modelVersionId: "model" }, checks: [], eligibleUnderPinnedPolicy: false, eligibilityBlockers: ["ENTRY_SOURCE_SUPERSEDED"] },
      controls: { recordVote: false, closeVoting: false, prepareDecisionProposal: false, finalizeDecision: false },
      controlBlockers: { recordVote: expect.arrayContaining(["ENTRY_SOURCE_SUPERSEDED"]) },
      readiness: { votingEligible: false, decisionEligible: false, aggregation: null },
    });
    await expect(getIcWorkspace(ctx, request)).rejects.toMatchObject({ code: "ENTRY_SOURCE_SUPERSEDED" });
    checkEvidence.mockResolvedValue(true);
    await expect(getIcWorkspace(ctx, inspection)).resolves.toMatchObject({
      underwriting: { eligibleUnderPinnedPolicy: true },
      controls: { recordVote: false },
      controlBlockers: { recordVote: ["HISTORICAL_PACKET_READ_ONLY"] },
    });
  });

  it("still refuses corrupted run identity and unrelated evidence errors", async () => {
    mockWorkspace({ ...row, result_hash: "" });
    await expect(getIcWorkspace(ctx, inspection)).rejects.toMatchObject({ code: "IC_CORRUPT_TRUTH" });
    mockWorkspace();
    checkEvidence.mockRejectedValue(new PeDomainError("PE_ENTITY_NOT_FOUND", "Source denied."));
    await expect(getIcWorkspace(ctx, inspection)).rejects.toMatchObject({ code: "PE_ENTITY_NOT_FOUND" });
  });

  it("rejects a new vote when the already-open exact basis becomes stale", async () => {
    const memoId = "00000000-0000-4000-8000-000000000005";
    const recommendationId = "00000000-0000-4000-8000-000000000006";
    query.mockImplementation(async (sql: string) => {
      if (sql.includes("INSERT INTO finnor_os.pe_ic_votes")) throw new Error("Stale vote reached persistence");
      if (sql.includes("SELECT 1 FROM finnor_os.users")) return { rowCount: 1, rows: [{ exists: 1 }] };
      const rows = sql.includes("pe_ic_cases") && sql.includes("FOR UPDATE")
        ? [{ id: caseId, tenant_id: ctx.auth.tenantId, investment_case_id: "investment", state: "VOTING", voting_basis_version: 3, current_recommendation_id: recommendationId, current_memo_id: memoId, primary_underwriting_run_id: runId }]
        : sql.includes(") scope,") ? [{ scope: {}, signers: [{ id: owner }], recommendation: { memo_id: memoId, underwriting_run_id: runId } }]
        : sql.includes("pe_ic_committee_membership_versions") ? [{ voting_eligible: true, effective_from: new Date(at), effective_until: null }]
        : sql.includes("pe_ic_recommendations") ? [{ memo_id: memoId, underwriting_run_id: runId }]
        : sql.includes("pe_ic_committee_config_versions") ? [{ policy_snapshot: policy }]
        : sql.includes("underwriting_runs") ? [row]
        : [];
      return { rows };
    });
    await expect(recordIcVote(ctx, { icCaseId: caseId, recommendationId, memoId, underwritingRunId: runId, expectedVotingBasisVersion: 3, expectedPacketRevision: digest, choice: "APPROVE", idempotencyKey: "stale-vote" }))
      .rejects.toMatchObject({ code: "IC_PACKET_REVISION_CONFLICT", details: { blockers: expect.arrayContaining(["ENTRY_SOURCE_SUPERSEDED"]) } });
  });
});
