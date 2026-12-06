import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocked = vi.hoisted(() => {
  const query = vi.fn();
  const release = vi.fn();
  const on = vi.fn(), removeListener = vi.fn();
  const connect = vi.fn(async () => ({ query, release, on, removeListener }));
  return { query, release, connect };
});

vi.mock("../../packages/db/index", () => ({ getPool: () => ({ connect: mocked.connect, query: mocked.query }) }));

import { withGovernedModelInvocation, withGovernedProviderInvocation } from "../../packages/db/compute-governor";

describe("distinct provider and model capacity contracts", () => {
  const original = process.env.FINNOR_ENVIRONMENT;

  beforeEach(() => {
    process.env.FINNOR_ENVIRONMENT = "production";
    mocked.query.mockReset();
    mocked.release.mockReset();
    mocked.connect.mockClear();
    mocked.query.mockImplementation(async (query: string | { text: string; values?: unknown[] }, params?: unknown[]) => {
      const statement = typeof query === "string" ? query : query.text;
      const values = typeof query === "string" ? params : query.values;
      if (statement.includes("FROM finnor_os.compute_resource_policies") && statement.includes("FOR UPDATE")) {
        const keys = values?.[0] as string[];
        return {
          rows: keys.filter((key) => key === "provider:microsoft-graph" || key === "model-provider:groq")
            .map((resource_key) => ({ resource_key })),
        };
      }
      if (statement.includes("INSERT INTO finnor_os.compute_resource_leases")) {
        const [keys,tokens]=values as [string[],string[]];
        const rows=keys.map((resource_key,index)=>({
          resource_key,rejected:false,lease_token:tokens[index],fence:"1",lease_seconds:120,
          initial_acquired_utc_micros:"1000000",initial_expires_utc_micros:"121000000",
        }));
        return {rows,rowCount:rows.length};
      }
      return { rows: [], rowCount: 1 };
    });
  });

  afterEach(() => {
    if (original === undefined) delete process.env.FINNOR_ENVIRONMENT;
    else process.env.FINNOR_ENVIRONMENT = original;
  });

  it("permits a configured Graph operation without an unrelated model:global policy", async () => {
    const invoke = vi.fn(async () => "provider-ok");
    await expect(withGovernedProviderInvocation({ provider: "microsoft-graph", tenantId: "tenant-a" }, invoke))
      .resolves.toBe("provider-ok");
    expect(invoke).toHaveBeenCalledOnce();
    expect(mocked.query).toHaveBeenCalledWith(expect.stringContaining("FOR UPDATE"), [["provider:microsoft-graph"]]);
    expect(mocked.release).toHaveBeenCalledTimes(2);
  });

  it("fails closed when a model invocation lacks the mandatory model:global policy", async () => {
    const invoke = vi.fn(async () => "model-should-not-run");
    await expect(withGovernedModelInvocation({ provider: "groq", model: "test", tenantId: "tenant-a" }, invoke))
      .rejects.toThrow("Mandatory compute resource policy is absent or disabled: model:global");
    expect(invoke).not.toHaveBeenCalled();
    expect(mocked.release).toHaveBeenCalledOnce();
  });
});
