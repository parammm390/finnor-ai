import { expect, it, vi } from "vitest";
import type { PeMutationContext } from "../../packages/private-equity/src/types";
import { currentDerivation, sha } from "../../packages/private-equity/src/evidence-execution/store";

const { tx, authorize, assertDependencies } = vi.hoisted(() => ({
  tx: vi.fn(),
  authorize: vi.fn(),
  assertDependencies: vi.fn(),
}));
vi.mock("../../packages/private-equity/src/owner-context", () => ({
  tx, authorize, assertDependencies,
  principal: () => "reviewer",
  unavailable: () => Object.assign(new Error("Evidence resource is unavailable in the authenticated scope"), { code: "PE_ENTITY_NOT_FOUND" }),
}));
vi.mock("../../packages/private-equity/src/enterprise-beliefs", () => ({
  loadEnterpriseBeliefView: vi.fn(async () => ({})),
}));

it("rejects a current model-backed derivation when its upstream source expires without a revision change", async () => {
  const root = { entityType: "external_organization", entityId: "company" };
  const base = { beliefView: { root }, work: { id: "work" }, witnesses: [], invalidationKeys: [] };
  const records = {
    downstream: {
      ...base, id: "downstream",
      sourceHandles: [{
        tenantId: "tenant", principalId: "reviewer", root,
        source: { kind: "model", subject: root, runId: "run-1", modelVersionId: "model-1" }, expiresAt: "2099-01-01T00:00:00.000Z",
        dependencies: [{ key: "derivation:upstream", revision: 7 }],
      }],
    },
    upstream: {
      ...base, id: "upstream",
      sourceHandles: [{ tenantId: "tenant", principalId: "reviewer", root, source: { kind: "metric", subject: root }, expiresAt: "2000-01-01T00:00:00.000Z", dependencies: [] }],
    },
  };
  const query = vi.fn((sql: string, params: string[]) => {
    if (sql.includes("FROM finnor_os.underwriting_runs")) return { rows: [{ work_id: "work" }] };
    expect(sql).toContain("FROM finnor_os.p4_derivations");
    const body = records[params[2] as keyof typeof records];
    return { rows: [{ body, digest: sha(body) }] };
  });
  tx.mockImplementation((_ctx, read) => read({ query }));
  const ctx = { auth: { tenantId: "tenant" } } as PeMutationContext;
  await expect(currentDerivation(ctx, "downstream")).rejects.toThrow("SOURCE_HANDLE_EXPIRED");
  expect(query.mock.calls.filter(([sql]) => sql.includes("p4_derivations")).map(([, params]) => params[2])).toEqual(expect.arrayContaining(["downstream", "upstream"]));
  expect(assertDependencies).not.toHaveBeenCalled();
});
