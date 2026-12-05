import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComputeTelemetrySnapshot } from "../../packages/db/compute-telemetry";
import type { ComputeControlLease, ComputeTelemetryPublication } from "../../packages/db/compute-control";

const fixture = vi.hoisted(() => ({
  collect: vi.fn(), persist: vi.fn(), lease: null as ComputeControlLease | null,
  emitted: [] as Record<string, unknown>[], persisted: [] as ComputeTelemetryPublication[],
}));
vi.mock("@finnor/db", async () => ({
  ...await import("../../packages/db/compute-telemetry"),
  COMPUTE_CLASS_SCALE_TARGETS: { INTERACTIVE: { ageSeconds: 60, backlogPerTask: 4 } },
  CURRENT_MIGRATION_HEAD: "fixture.sql",
  getPool: () => ({}),
  startComputeControlLeadership: () => ({ currentLease: () => fixture.lease, isLeader: () => fixture.lease !== null, stop() {} }),
  withMaintainedComputeTelemetry: fixture.collect,
  writeComputeTelemetryPublication: fixture.persist,
}));
vi.mock("@finnor/tools", () => ({ getRuntimeReleaseMetadata: () => ({ commitSha: "a".repeat(40) }) }));
vi.mock("../../apps/worker/src/heartbeat", () => ({ WORKER_HEARTBEAT_ID: "publisher-a" }));

import { startComputeTelemetry } from "../../apps/worker/src/telemetry";

function snapshot(eligibleQueued: number, validForMs: number): ComputeTelemetrySnapshot {
  return {
    workloadClass: "INTERACTIVE", eligibleQueued, oldestEligibleAgeSeconds: 0,
    runningJobs: 0, activeSseConnections: 0, freshRunningTasks: 2,
    backlogPerTask: eligibleQueued / 2, scalePressure: eligibleQueued / 8,
    observedAt: new Date().toISOString(),
    proof: { version: 1, source: "maintained", generation: "1",
      validUntil: new Date(Date.now() + validForMs).toISOString(), validForMs,
      promotedJobRows: 0, unqualifiedSseConnections: 0 },
  };
}

describe("compute publisher emits only a current source proof", () => {
  let controller: AbortController;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance", "Date"] });
    vi.stubEnv("P3_DISABLE_TELEMETRY", "0");
    fixture.lease = { leaseName: "telemetry:INTERACTIVE", ownerId: "publisher-a", token: "token-a", fence: 1 };
    fixture.emitted = [];
    fixture.persisted = [];
    fixture.collect.mockReset();
    fixture.persist.mockReset().mockImplementation(async (_client: unknown, _lease: unknown, publication: ComputeTelemetryPublication) => {
      fixture.persisted.push(publication);
      return true;
    });
    vi.spyOn(console, "log").mockImplementation((message: string) => { fixture.emitted.push(JSON.parse(message)); });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    controller = new AbortController();
  });
  afterEach(() => {
    controller.abort();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it("publishes the fresh count in the same tick when COMMIT crosses the first proof's boundary", async () => {
    let first = true;
    fixture.collect.mockImplementation(async (_pool: unknown, _request: unknown,
      accept: (client: unknown, current: ComputeTelemetrySnapshot) => Promise<ComputeTelemetrySnapshot>) => {
      const crossedBoundary = first;
      first = false;
      const current = snapshot(crossedBoundary ? 0 : 2, crossedBoundary ? 5 : 5_000);
      const accepted = await accept({}, current);
      if (crossedBoundary) await new Promise((resolve) => setTimeout(resolve, 10));
      return accepted;
    });
    startComputeTelemetry("INTERACTIVE", controller.signal);
    await vi.advanceTimersByTimeAsync(3_050);
    expect(fixture.emitted).toHaveLength(1);
    expect(fixture.emitted[0]).toMatchObject({ EligibleQueued: 2, ScalePressure: 0.25, TelemetryDegraded: 0 });
    expect(fixture.persisted.at(-1)?.snapshot).toMatchObject({ eligibleQueued: 2 });
  });

  it("finishes the tick with the unsafe scale-in floor when every fresh proof expires", async () => {
    fixture.collect.mockImplementation(async (_pool: unknown, _request: unknown,
      accept: (client: unknown, current: ComputeTelemetrySnapshot) => Promise<ComputeTelemetrySnapshot>) => {
      const accepted = await accept({}, snapshot(0, 5));
      await new Promise((resolve) => setTimeout(resolve, 10));
      return accepted;
    });
    startComputeTelemetry("INTERACTIVE", controller.signal);
    await vi.advanceTimersByTimeAsync(3_100);
    expect(fixture.emitted).toHaveLength(1);
    expect(fixture.emitted[0]).toMatchObject({ ScalePressure: 1, TelemetryDegraded: 1 });
    expect(fixture.emitted[0]).not.toHaveProperty("EligibleQueued");
    expect(fixture.persisted.at(-1)?.status).toBe("degraded");
  });

  it("does not emit a predecessor's committed observation after ownership changes", async () => {
    fixture.collect.mockImplementation(async (_pool: unknown, _request: unknown,
      accept: (client: unknown, current: ComputeTelemetrySnapshot) => Promise<ComputeTelemetrySnapshot>) => {
      const accepted = await accept({}, snapshot(0, 5_000));
      fixture.lease = { ...fixture.lease!, token: "successor-token", fence: 2 };
      return accepted;
    });
    startComputeTelemetry("INTERACTIVE", controller.signal);
    await vi.advanceTimersByTimeAsync(3_050);
    expect(fixture.emitted).toEqual([]);
  });
});
