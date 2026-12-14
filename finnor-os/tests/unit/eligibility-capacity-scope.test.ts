import { describe, expect, it } from "vitest";
import { eligibilityCapacityForWork } from "../../packages/orchestration/src/eligibility-capacity-scope";

const work = (n: number) => `843edb83-5ec0-48a3-bae4-${String(n).padStart(12,"0")}`;
const ref = (id: string) => ({ owner: "S5", id, version: "1", contentDigest: "a".repeat(64) });
const a = ref("a"), b = ref("b");
describe("disposable eligibility allocation selection", () => {
  it("keeps accepted single-reservation profiles and no-reservation profiles working", () => {
    expect(eligibilityCapacityForWork({ origin: "test", testCapacity: a }, work(1))).toEqual({ ok: true, ref: a });
    expect(eligibilityCapacityForWork({ origin: "test" }, work(1))).toEqual({ ok: true, ref: undefined });
  });
  it("selects only the exact original Work; deleting its binding cannot borrow its neighbor's", () => {
    const config = { testCapacityByWork: { [work(1)]: a, [work(2)]: b } };
    expect(eligibilityCapacityForWork(config, work(1))).toEqual({ ok: true, ref: a });
    expect(eligibilityCapacityForWork(config, work(2))).toEqual({ ok: true, ref: b });
    expect(eligibilityCapacityForWork(config, work(3))).toEqual({ ok: true, ref: undefined });
    delete config.testCapacityByWork[work(1)];
    expect(eligibilityCapacityForWork(config, work(1))).toEqual({ ok: true, ref: undefined });
    expect(eligibilityCapacityForWork(config, work(2))).toEqual({ ok: true, ref: b });
  });
  it("rejects ambiguous mixed modes, malformed scopes and over-broad maps instead of silently dropping a hold", () => {
    const oversized = Object.fromEntries(Array.from({ length: 65 }, (_,i) => [work(i), a]));
    for (const config of [
      { testCapacity: a, testCapacityByWork: { [work(1)]: b } }, { testCapacityByWork: { "*": b } },
      { testCapacityByWork: { [work(1)]: { ...a, owner: "S4" } } }, { testCapacityByWork: oversized },
    ]) expect(eligibilityCapacityForWork(config, work(1))).toEqual({ ok: false });
  });
});
