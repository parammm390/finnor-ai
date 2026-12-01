import { describe, expect, it } from "vitest";
import { grantResourcesApply } from "../../packages/authority/src/resource-composition";

describe("resource policy composition", () => {
  it("applies allow grants only when they cover every requested resource", async () => {
    const resources = ["ledger", "report"];
    expect(await grantResourcesApply("allow", resources, async resource => resource === "ledger")).toBe(false);
    expect(await grantResourcesApply("allow", resources, async () => true)).toBe(true);
  });

  it("applies a deny whenever a requested resource matches its type and scope", async () => {
    const resources = [{ type: "ledger", id: "a" }, { type: "report", id: "b" }];
    const matches = async (resource: typeof resources[number]) => resource.type === "ledger" && resource.id === "a";
    expect(await grantResourcesApply("deny", resources, matches)).toBe(true);
    expect(await grantResourcesApply("deny", resources, async resource => resource.type === "ledger" && resource.id === "b")).toBe(false);
  });

  it("checks every finite resource-subset composition against the stated quantifiers", async () => {
    for (let requested = 0; requested < 16; requested++) {
      const resources = [0, 1, 2, 3].filter(index => requested & (1 << index));
      for (let covered = 0; covered < 16; covered++) {
        const matches = async (resource: number) => Boolean(covered & (1 << resource));
        expect(await grantResourcesApply("allow", resources, matches)).toBe((requested & covered) === requested);
        expect(await grantResourcesApply("deny", resources, matches)).toBe((requested & covered) !== 0);
      }
    }
  });
});
