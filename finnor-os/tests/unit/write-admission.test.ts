import { describe, expect, it } from "vitest";
import { createWriteAdmission } from "../../packages/private-equity/src/write-admission";

describe("tenant write admission", () => {
  it("serializes local peers, admits other tenants and releases the oldest waiter on error", async () => {
    const schedule = createWriteAdmission(5_000, 4);
    const events: string[] = [];
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const first = schedule("a", async () => {
      events.push("first");
      await held;
      await schedule("a", async () => { events.push("nested"); });
      throw new Error("rolled back");
    });
    const second = schedule("a", async () => { events.push("second"); return 2; });
    const third = schedule("a", async () => { events.push("third"); return 3; });
    await schedule("b", async () => { events.push("independent"); });
    expect(events).toEqual(["first", "independent"]);
    release();
    await expect(first).rejects.toThrow("rolled back");
    expect(await Promise.all([second, third])).toEqual([2, 3]);
    expect(events).toEqual(["first", "independent", "nested", "second", "third"]);
  });

  it("falls back once on overload or timeout without releasing the running writer", async () => {
    const schedule = createWriteAdmission(20, 1);
    let release!: () => void;
    let count = 0;
    const held = new Promise<void>(resolve => { release = resolve; });
    const first = schedule("a", async () => { await held; return ++count; });
    const delayed = schedule("a", async () => ++count);
    expect(await schedule("a", async () => ++count)).toBe(1);
    expect(await delayed).toBe(2);
    const last = schedule("a", async () => ++count);
    expect(count).toBe(2);
    release();
    expect(await first).toBe(3);
    expect(await last).toBe(4);
  });
});
