import { createHash } from "node:crypto";

export const classes = ["signed_thread_read", "signed_action_reject", "scheduled_learning_digest", "capability_duckdb"] as const;
export type WorkClass = typeof classes[number];
export type Outcome = "correct_on_time" | "late" | "incorrect" | "expired" | "rejected" | "unfinished";
export const outcomes: Outcome[] = ["correct_on_time", "late", "incorrect", "expired", "rejected", "unfinished"];

export interface Manifest {
  schema: "finnor.k01-k11.open-loop.v1";
  seed: string;
  profile: string;
  arrivalTrace: { source: "proposed-frozen-mix"; comparableMeasuredTrace: null; explanation: string };
  mix: Record<WorkClass, number>;
  points: Array<{ id: string; offersPerSecond: number; durationMs: number }>;
  deadlines: Record<WorkClass, { ms: number; provenance: string; original: boolean }>;
  originalInteractiveP95Ms: number | null;
  originalProductionEnvelopeAvailable: boolean;
  externalProviderQuota: null;
  alignment: { rateLimitWindowMs: number; startPhaseMs: number; alignToWindow: boolean };
  resourceEnvelope: {
    workerProcesses: 2; backgroundConcurrency: 2; heavyConcurrency: 1;
    nodeOldSpaceMiB: 512; postgresMaxConnections: 40; applicationPoolMaxPerProcess: 10;
    queuePollMs: 2000; observerIntervalMs: number; physicalMemoryCapBytes: null; cpuAffinity: number[];
  };
  qualificationGaps: string[];
}

export interface Offer {
  offerId: string; pointId: string; sequence: number; offsetMs: number; workClass: WorkClass;
  tenantId: string; tenantLabel: "heavy" | "small" | "scheduled-obligation";
  actorId: string | null; deadlineBudgetMs: number; actionId?: string; obligationKey?: string;
}

export interface LedgerRow extends Offer {
  offeredAtMs: number; deadlineAtMs: number; dispatchAtMs: number | null; driverLagMs: number | null;
  acceptedAtMs: number | null; verifiedAtMs: number | null; terminalAtMs: number | null;
  outcome: Outcome; statusCode: number | null; jobId: string | null; runId: string | null;
  queueCreatedAtMs: number | null; claimedAtMs: number | null; handlerStartedAtMs: number | null;
  handlerEndedAtMs: number | null; jobCompletedAtMs: number | null;
  latencyMs: number | null; queueAgeMs: number | null; timeToClaimMs: number | null;
  oracle: string; observed: Record<string, unknown> | null; failure: string | null;
  expiredByTransport: boolean; censoredAtMs: number | null;
}

export function sha(value: string | Buffer): string { return createHash("sha256").update(value).digest("hex"); }
/** Independent implementation of the public canonical-result digest format.
 * Deliberately does not import the capability owner's digest implementation. */
export function canonicalSha(value: unknown): string {
  const canonical = (entry: unknown): unknown => {
    if (Array.isArray(entry)) return entry.map(canonical);
    if (entry && typeof entry === "object") {
      const source = entry as Record<string, unknown>;
      return Object.fromEntries(Object.keys(source).sort((left, right) => left.localeCompare(right)).map(key => [key, canonical(source[key])]));
    }
    return entry;
  };
  return sha(JSON.stringify(canonical(value)) ?? "undefined");
}
export function stableUuid(value: string): string {
  const h = sha(value).slice(0, 32).split(""); h[12] = "4"; h[16] = "8";
  return `${h.slice(0, 8).join("")}-${h.slice(8, 12).join("")}-${h.slice(12, 16).join("")}-${h.slice(16, 20).join("")}-${h.slice(20).join("")}`;
}
export function identity(seed: string, point: string, label: "heavy" | "small") {
  // Stable tenant ordering makes the initial two-capability arrival burst a
  // reproducible heavy-then-small queue obligation, independent of UUID RNG.
  const tail = stableUuid(`${seed}:${point}:tenant:${label}`).slice(8);
  return { tenantId: `${label === "heavy" ? "00000001" : "fffffff1"}${tail}`,
    actorId: stableUuid(`${seed}:${point}:actor:${label}`) };
}

/** No completion feedback is an input to this schedule. Every ten offers retain
 * exactly the proposed 40/30/20/10 mix. Two initial capability offers form the
 * explicitly frozen fairness burst; their original slots are simply vacated. */
export function freezeOffers(manifest: Manifest): Offer[] {
  if (manifest.schema !== "finnor.k01-k11.open-loop.v1") throw Error("unsupported_manifest");
  for (const [key, expected] of Object.entries({ signed_thread_read: .4, signed_action_reject: .3, scheduled_learning_digest: .2, capability_duckdb: .1 })) {
    if (manifest.mix[key as WorkClass] !== expected) throw Error(`mix_must_be_frozen:${key}`);
  }
  const pattern: WorkClass[] = ["capability_duckdb", "signed_thread_read", "signed_action_reject", "scheduled_learning_digest", "signed_thread_read", "signed_action_reject", "signed_thread_read", "scheduled_learning_digest", "signed_action_reject", "signed_thread_read"];
  const output: Offer[] = [];
  for (const point of manifest.points) {
    const count = point.offersPerSecond * point.durationMs / 1000;
    if (!Number.isSafeInteger(count) || count < 20 || count % 10) throw Error(`point_count_must_be_multiple_of_ten_at_least_twenty:${point.id}`);
    const classCounts = new Map<WorkClass, number>();
    for (let sequence = 0; sequence < count; sequence++) {
      const workClass = pattern[sequence % 10];
      const classSequence = classCounts.get(workClass) ?? 0; classCounts.set(workClass, classSequence + 1);
      const offerId = stableUuid(`${manifest.seed}:${point.id}:offer:${sequence}`);
      const label = classSequence % 10 === 1 ? "small" : "heavy";
      const who = identity(manifest.seed, point.id, label);
      const digest = workClass === "scheduled_learning_digest";
      output.push({ offerId, pointId: point.id, sequence,
        offsetMs: workClass === "capability_duckdb" && classSequence < 2 ? classSequence * 10 : sequence * 1000 / point.offersPerSecond,
        workClass, tenantLabel: digest ? "scheduled-obligation" : label,
        tenantId: digest ? stableUuid(`${manifest.seed}:${point.id}:digest-tenant:${offerId}`) : who.tenantId,
        actorId: digest ? null : who.actorId,
        deadlineBudgetMs: manifest.deadlines[workClass].ms,
        ...(workClass === "signed_action_reject" ? { actionId: stableUuid(`action:${offerId}`) } : {}),
        ...(digest ? { obligationKey: `k01-k11:${point.id}:original-scheduled-obligation:${offerId}` } : {}),
      });
    }
  }
  return output.sort((a, b) => manifest.points.findIndex(p => p.id === a.pointId) - manifest.points.findIndex(p => p.id === b.pointId) || a.offsetMs - b.offsetMs || a.sequence - b.sequence);
}

export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)];
}
export function summary(rows: LedgerRow[], durationMs: number) {
  const counts = Object.fromEntries(outcomes.map(key => [key, rows.filter(r => r.outcome === key).length]));
  const completed = rows.filter(row => row.outcome === "correct_on_time" || row.outcome === "late");
  const successful = rows.filter(row => row.outcome === "correct_on_time");
  const latencies = completed.flatMap(row => row.latencyMs === null ? [] : [row.latencyMs]);
  const claims = rows.flatMap(row => row.timeToClaimMs === null ? [] : [row.timeToClaimMs]);
  return { offers: rows.length, outcomes: counts, reconciled: Object.values(counts).reduce((a, b) => a + b, 0) === rows.length,
    correctOnTimePerMinute: successful.length * 60_000 / durationMs,
    correctOnTimeFraction: rows.length ? successful.length / rows.length : null,
    verifiedLatencyMs: { sampleCount: latencies.length, p50: percentile(latencies, .5), p95: percentile(latencies, .95), p99: percentile(latencies, .99), max: latencies.length ? Math.max(...latencies) : null },
    // Successful latency alone cannot hide rejected or expired observations.
    deadlineMissOrNotVerifiedCount: rows.length - successful.length,
    timeToClaimMs: { sampleCount: claims.length, p95: percentile(claims, .95), p99: percentile(claims, .99), max: claims.length ? Math.max(...claims) : null },
    driverLagMs: { p95: percentile(rows.flatMap(r => r.driverLagMs === null ? [] : [r.driverLagMs]), .95), max: rows.length ? Math.max(...rows.map(r => r.driverLagMs ?? 0)) : null },
  };
}

export const csvBytes = Buffer.from("customer,revenue\na,40\nb,60\n");
export const capabilityQuery = "SELECT customer,revenue,revenue/sum(revenue) OVER() AS share FROM sales ORDER BY customer";
export const expectedCapabilityRows = [["a", 40, .4], ["b", 60, .6]];
export const expectedDigest = { actionType: "record_finding", total: 10, draft: 0, pending: 0, completed: 5, failed: 5, rejected: 0, needsHumanReview: 0, blockedIntegration: 0, decided: 10, failureRate: .5, rejectionRate: 0 };
export const expectedDigestSummary = "record_finding is failing 50% of the time (5/10) over the last 90 days — may be worth reviewing its policy.";
export const threadText = "Frozen qualification thread: revenue is 100; customer a contributes 40 and customer b contributes 60.";
