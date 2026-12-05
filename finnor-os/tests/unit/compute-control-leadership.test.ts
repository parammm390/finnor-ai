import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const database = vi.hoisted(() => ({ acquire: vi.fn(), renew: vi.fn(), released: [] as string[] }));
vi.mock("../../packages/db/index", () => ({ getPool: () => ({
  query: async (input: string | { text: string; values?: unknown[] }, parameters?: unknown[]) => {
    const sql = typeof input === "string" ? input : input.text;
    const values = parameters ?? (typeof input === "string" ? [] : input.values ?? []);
    if (sql.startsWith("INSERT INTO compute_control_leases")) return database.acquire(values);
    if (sql.includes("SET expires_at=GREATEST")) {
      database.released.push(String(values[2]));
      return { rowCount: 1, rows: [] };
    }
    return database.renew(values);
  },
}) }));

import { startComputeControlLeadership } from "../../packages/db/compute-control";

type Reply = { rowCount: number; rows: { lease_token: string; fence: string }[] };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const grant = (values: unknown[]): Reply => ({ rowCount: 1,
  rows: [{ lease_token: String(values[2]), fence: "1" }] });
const renewed: Reply = { rowCount: 1, rows: [] };

describe("compute control leadership has bounded local authority", () => {
  const controllers: AbortController[] = [];
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance", "Date"] });
    database.acquire.mockReset().mockImplementation(async (values: unknown[]) => grant(values));
    database.renew.mockReset().mockResolvedValue(renewed);
    database.released = [];
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    for (const controller of controllers.splice(0)) controller.abort();
    vi.clearAllTimers();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  const start = () => {
    const controller = new AbortController();
    controllers.push(controller);
    return { controller, leader: startComputeControlLeadership("telemetry:INTERACTIVE", "owner-a", controller.signal, undefined, 15) };
  };

  it("expires leadership while its renewal request hangs", async () => {
    database.renew.mockReturnValue(new Promise(() => undefined));
    const { leader } = start();
    await vi.advanceTimersByTimeAsync(0);
    expect(leader.isLeader()).toBe(true);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(leader.currentLease()).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(leader.isLeader()).toBe(false);
    expect(leader.currentLease()).toBeNull();
  });

  it("does not extend acquisition authority by the response latency", async () => {
    const acquisition = deferred<Reply>();
    let values: unknown[] = [];
    database.acquire.mockImplementation((input: unknown[]) => { values = input; return acquisition.promise; });
    database.renew.mockReturnValue(new Promise(() => undefined));
    const { leader } = start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(leader.isLeader()).toBe(false);
    acquisition.resolve(grant(values));
    await vi.advanceTimersByTimeAsync(0);
    expect(leader.isLeader()).toBe(true);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(leader.isLeader()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(leader.isLeader()).toBe(false);
  });

  it("bounds a delayed renewal from its request start", async () => {
    const renewal = deferred<Reply>();
    database.renew.mockReturnValueOnce(renewal.promise).mockReturnValue(new Promise(() => undefined));
    const { leader } = start();
    await vi.advanceTimersByTimeAsync(8_000);
    renewal.resolve(renewed);
    await vi.advanceTimersByTimeAsync(0);
    expect(leader.isLeader()).toBe(true);
    await vi.advanceTimersByTimeAsync(11_999);
    expect(leader.isLeader()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(leader.isLeader()).toBe(false);
  });

  it("discards and releases a grant arriving after its local deadline", async () => {
    const acquisition = deferred<Reply>();
    let values: unknown[] = [];
    database.acquire.mockImplementation((input: unknown[]) => { values = input; return acquisition.promise; });
    const { leader } = start();
    await vi.advanceTimersByTimeAsync(15_100);
    acquisition.resolve(grant(values));
    await vi.advanceTimersByTimeAsync(0);
    expect(leader.currentLease()).toBeNull();
    expect(database.released).toContain(String(values[2]));
  });

  it("does not resurrect leadership when acquisition finishes after abort", async () => {
    const acquisition = deferred<Reply>();
    let values: unknown[] = [];
    database.acquire.mockImplementation((input: unknown[]) => { values = input; return acquisition.promise; });
    const { leader, controller } = start();
    controller.abort();
    acquisition.resolve(grant(values));
    await vi.advanceTimersByTimeAsync(0);
    expect(leader.isLeader()).toBe(false);
    expect(database.released).toContain(String(values[2]));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(leader.currentLease()).toBeNull();
  });

  it("returns a defensive copy of the current lease", async () => {
    const { leader } = start();
    await vi.advanceTimersByTimeAsync(0);
    const exposed = leader.currentLease()!;
    const original = { ...exposed };
    exposed.token = "forged-token";
    exposed.fence = 999;
    expect(leader.currentLease()).toEqual(original);
  });
});
