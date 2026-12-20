import { afterEach, expect, it, vi } from "vitest";
import { createDefaultPluginRegistry, plannerActionTypesForVertical } from "@finnor/orchestration";
import { planningCapabilitiesForVertical } from "../../packages/orchestration/src/plugin-registry";
import { capabilityError } from "../../apps/api/lib/capabilities";
import { CapabilityEngineError } from "../../packages/tools/src/capabilities/python-runner";

afterEach(() => vi.unstubAllEnvs());

it.each([undefined, "", "{}", '["exa",null]', "[]", '["firecrawl"]'])("withholds unavailable actions for EC2 inventory %s", raw => {
  vi.stubEnv("FINNOR_WORKER_RUNTIME", "ec2");
  vi.stubEnv("FINNOR_CONFIGURED_TOOLS", raw);
  const registry = createDefaultPluginRegistry();
  const manifest = planningCapabilitiesForVertical(registry, "private_equity");
  for (const action of ["search_web", "computer_task"]) {
    expect(manifest.find(entry => entry.capability === action)).toMatchObject({
      available: false, modelProposable: false, health: "unavailable",
    });
    expect(plannerActionTypesForVertical(registry, "private_equity")).not.toContain(action);
  }
  expect(plannerActionTypesForVertical(registry, "private_equity")).toContain("create_task");
});

it("selects discovery and browser execution independently without putting Steel credentials on the planner", () => {
  const registry = createDefaultPluginRegistry();
  vi.stubEnv("FINNOR_CONFIGURED_TOOLS", '["exa"]');
  expect(plannerActionTypesForVertical(registry, "none")).toContain("search_web");
  expect(plannerActionTypesForVertical(registry, "none")).not.toContain("computer_task");
  vi.stubEnv("FINNOR_CONFIGURED_TOOLS", '["parallel"]');
  expect(plannerActionTypesForVertical(registry, "none")).not.toContain("search_web");
  vi.stubEnv("FINNOR_CONFIGURED_TOOLS", '["parallel_search"]');
  expect(plannerActionTypesForVertical(registry, "none")).toContain("search_web");
  vi.stubEnv("FINNOR_CONFIGURED_TOOLS", '["steel"]');
  expect(plannerActionTypesForVertical(registry, "none")).toContain("computer_task");
  expect(plannerActionTypesForVertical(registry, "none")).not.toContain("search_web");
});

it("distinguishes deployment configuration failures from invalid input", async () => {
  const response = capabilityError(new CapabilityEngineError("MODAL_NOT_CONFIGURED"));
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ code: "MODAL_NOT_CONFIGURED" });
});
