import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { expect, it, vi } from "vitest";
import { closePool } from "@finnor/db";
import { clearMicrosoftGraphTokenCache, setMicrosoftIdentityTestOverrides } from "@finnor/provider-microsoft365";
import { syncSource } from "../../apps/worker/src/handlers/sync-source";
import { migrate } from "../../packages/db/migrate";
import {
  graphPath, issuer, jwks, makePage, pageSize, readbackPublicKey, readObservations, scope,
  seedReplayIdentity, seedReplaySource, signedCoverage, signReadback, type ReplaySource,
} from "./microsoft365-sync-replay-fixture";

const output = process.env.D01_REPLAY_OUTPUT;
const rates = [3, 6, 9, 15, 30]; // Provider pages per minute
const windowMs = 40_000;
const drainMs = 10_000;
const graphQuotaPerSecond = 25;
const graphResponseMs = 2;
const checkpointJob = (source: ReplaySource) => ({
  tenantId: source.tenantId, integrationId: source.integrationId, sourceScopeId: source.sourceScopeId, scope,
});

type Page = ReturnType<typeof makePage>;
type Offered = Page & { committed: number; committedAt: string; offeredLateMs: number };
type Verified = Awaited<ReturnType<typeof verifyPage>>;
type VerifiedSlot = Omit<Verified["slots"][number], "outcome"> & {
  outcome: Outcome;
  latestOfferedVersion: string | undefined;
};
type Outcome = "correct_update" | "expected_uncertainty" | "failure" | "unfinished";
type Checkpoint = { cursor: { token?: string; phase: string }; status: string; recovery: { cursor?: { phase: string } } };

function percentile(values: number[], fraction: number): number | null {
  const ordered = [...values].sort((first, second) => first - second);
  return ordered[Math.ceil(ordered.length * fraction) - 1] ?? null;
}

function canonicalRelations(items: unknown[]) {
  return items.map((item) => JSON.stringify(Object.entries(item as Record<string, unknown>).sort()))
    .sort();
}

async function checkpoint(admin: pg.Client, source: ReplaySource): Promise<Checkpoint> {
  const result = await admin.query<Checkpoint>(
    "SELECT cursor,status,recovery FROM finnor_os.integration_sync_checkpoints WHERE tenant_id=$1 AND source_scope_id=$2",
    [source.tenantId, source.sourceScopeId],
  );
  return result.rows[0]!;
}

async function verifyPage(source: ReplaySource, page: Page) {
  const [coverage, readback] = await Promise.all([
    signedCoverage(source.token, source.sourceScopeId),
    readObservations(source.token, source, page.expected.map((row) => row.externalId), page.expected.map((row) => row.version)),
  ]);
  const body = await coverage.json() as {
    sourceCoverage?: Array<{ sourceScopeId: string; coverage: { state: string }; freshness: { state: string } }>;
  };
  const scopeRead = body.sourceCoverage?.find((row) => row.sourceScopeId === source.sourceScopeId);
  const scopeCorrect = coverage.status === 200 && scopeRead?.coverage.state === "COMPLETE" && scopeRead.freshness.state === "fresh";
  const byIdentity = new Map(readback.map((row) => [row.external_id + "/" + row.source_version, row]));
  const expectedUnique = page.expected.filter((row) => !row.duplicateDelivery).length;
  const slots = page.expected.map((expected, slot) => {
    const actual = byIdentity.get(expected.externalId + "/" + expected.version) ?? null;
    const disposition = expected.ambiguous ? "ambiguous" : expected.deleted ? "tombstoned" : "observed";
    const expectedCandidates = expected.ambiguous ? [source.worldRoot, source.alternateRoot].sort() : [];
    const storedCandidates = actual?.candidate_roots?.map((item) => item.root.entityId).sort() ?? [];
    const relations = actual && Array.isArray(actual.provider_parent_refs)
      ? canonicalRelations(actual.provider_parent_refs) : [];
    const checks = {
      scope: Boolean(scopeCorrect),
      identity: readback.length === expectedUnique && byIdentity.size === expectedUnique && Boolean(actual),
      record: actual?.observed_at.toISOString() === expected.observedAt && actual.provider_deleted === expected.deleted
        && actual.subject === expected.subject && actual.body === expected.body,
      relations: JSON.stringify(relations) === JSON.stringify(canonicalRelations(expected.parentRefs)),
      materialization: actual?.materialization_status === disposition
        && actual.mapping_status === (expected.ambiguous ? "ambiguous" : "mapped")
        && actual.evidence_version === expected.evidenceVersion && actual.snapshot_version === expected.version
        && actual.snapshot_deleted === String(expected.deleted) && actual.chunks > 0,
      provenance: actual?.untrusted === "untrusted_evidence" && actual.instruction_eligible === "false",
      root: Boolean(actual) && JSON.stringify(actual?.evidence_roots)
        === JSON.stringify(expected.ambiguous ? [] : [source.worldRoot])
        && JSON.stringify(storedCandidates) === JSON.stringify(expectedCandidates),
      downstream: actual?.downstream_type === expected.eventType && actual.downstream_status === "unmatched"
        && actual.downstream_resource === (expected.ambiguous ? actual.evidence_source_id : source.worldRoot)
        && actual.downstream_source === actual.evidence_version_id,
    };
    const outcome: Outcome = Object.values(checks).every(Boolean) ? expected.ambiguous ? "expected_uncertainty" : "correct_update" : "failure";
    return { slot, expected, actual, checks, outcome };
  });
  const identitySlots = slots.filter((row) => row.outcome !== "failure" && !row.expected.duplicateDelivery);
  if (new Set(identitySlots.map((row) => row.actual?.evidence_source_id)).size !== identitySlots.length) {
    for (const row of identitySlots) row.outcome = "failure";
  }
  return { httpStatus: coverage.status, scope: scopeRead ?? null, slots };
}

async function pgTotals(admin: pg.Client, startLsn: string) {
  const { rows } = await admin.query(
    `SELECT query,calls::int,rows::int,round(total_exec_time::numeric,3)::float8 execution_ms
     FROM public.pg_stat_statements
     WHERE userid=(SELECT oid FROM pg_roles WHERE rolname='finnor_app') AND dbid=(SELECT oid FROM pg_database WHERE datname=current_database())`,
  );
  const phases: Record<string, { calls: number; executionMs: number }> = {};
  let writes = 0;
  let writeStatements = 0;
  let lockStatements = 0;
  for (const stat of rows) {
    const query = String(stat.query).toLowerCase();
    const phase = /^(begin|commit|rollback|set local)|set_config\('app/.test(query) ? "transaction"
      : /reconciliation_cases/.test(query) ? "reconciliation"
      : /provider_parent_refs|provider_object_root_bindings/.test(query) ? "provider_identity_and_relations"
      : /evidence_source|evidence_chunks/.test(query) ? "evidence"
      : /\bjobs\b/.test(query) ? "enqueue_and_jobs"
      : /\bintegration_events\b|\bwork_event_waits\b/.test(query) ? "downstream"
      : "other";
    const total = phases[phase] ??= { calls: 0, executionMs: 0 };
    total.calls += stat.calls;
    total.executionMs += stat.execution_ms;
    if (/^\s*(insert|update|delete)\b/.test(query)) {
      writeStatements += stat.calls;
      writes += stat.rows;
    }
    if (/pg_advisory_xact_lock|\bfor (?:no key )?update\b|\bfor share\b/.test(query)) lockStatements += stat.calls;
  }
  const wal = await admin.query<{ bytes: number }>(
    "SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(),$1)::float8 bytes", [startLsn],
  );
  return {
    applicationStatements: rows.reduce((sum, stat) => sum + stat.calls, 0),
    writeStatements, topLevelRowsWritten: writes, explicitLockStatements: lockStatements,
    walBytes: wal.rows[0]!.bytes, phases,
  };
}

function installGraph(get: (url: URL) => Promise<Response>) {
  let authCalls = 0;
  let authBytes = 0;
  const token = JSON.stringify({ access_token: "graph-fixture-token", expires_in: 3_600 });
  clearMicrosoftGraphTokenCache();
  setMicrosoftIdentityTestOverrides({
    stsSender: async () => "fixture-sts-assertion",
    fetch: async () => {
      authCalls++;
      authBytes += Buffer.byteLength(token);
      return new Response(token, { headers: { "content-type": "application/json" } });
    },
  });
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === issuer && url.pathname === "/auth/v1/.well-known/jwks.json") return Response.json(jwks);
    if (url.origin === "https://graph.microsoft.com") return get(url);
    throw new Error(`Unexpected replay host ${url.hostname}`);
  });
  return () => ({ authCalls, authBytes });
}

async function runRate(admin: pg.Client, source: ReplaySource, rate: number, revision: string) {
  const pages = Array.from({ length: rate * windowMs / 60_000 }, (_, index) => makePage(index));
  const offered: Offered[] = [];
  const results = new Map<number, {
    ready: number;
    observationWriteMs: number;
    slots: VerifiedSlot[];
    proofHash: string;
  }>();
  const latestOffered = new Map<string, string>();
  const failures = new Map<number, string>();
  const readbacks: ReturnType<typeof signReadback>[] = [];
  const backlog: Array<{ atMs: number; pages: number; blockedSessions: number; heldAdvisoryOrTupleLocks: number }> = [];
  let graphCalls = 0;
  let graphBytes = 0;
  let graphReady = 0;
  let nextGraphSlot = 0;
  const authCost = installGraph(async (url) => {
    const index = Number(url.searchParams.get("deltatoken"));
    const page = offered[index];
    if (!page || url.pathname !== new URL(graphPath).pathname) throw new Error("Worker requested a Graph page before its source commit");
    graphCalls++;
    graphBytes += Buffer.byteLength(page.bytes);
    const available = Math.max(performance.now(), nextGraphSlot);
    nextGraphSlot = available + 1_000 / graphQuotaPerSecond;
    await delay(available - performance.now() + graphResponseMs);
    graphReady = performance.now();
    return new Response(page.bytes, { headers: { "content-type": "application/json" } });
  });
  await admin.query("SELECT public.pg_stat_statements_reset()");
  const startLsn = (await admin.query<{ lsn: string }>("SELECT pg_current_wal_insert_lsn()::text lsn")).rows[0]!.lsn;
  let feedComplete = false;
  let workerComplete = false;
  const start = performance.now();
  const offerEnd = start + windowMs;
  const stop = offerEnd + drainMs;
  const producer = (async () => {
    for (const page of pages) {
      const scheduled = start + page.page * 60_000 / rate;
      const wait = scheduled - performance.now();
      if (wait > 0) await delay(wait);
      const committed = performance.now();
      for (const record of page.expected) latestOffered.set(record.externalId, record.version);
      offered.push({ ...page, committed, committedAt: new Date().toISOString(), offeredLateMs: Math.max(0, committed - scheduled) });
    }
    feedComplete = true;
  })();
  const worker = (async () => {
    for (let index = 0; performance.now() < stop;) {
      const page = offered[index];
      if (!page) {
        if (feedComplete) break;
        await delay(2);
        continue;
      }
      try {
        await syncSource(checkpointJob(source));
        const observationWriteMs = performance.now() - graphReady;
        const verified = await verifyPage(source, page);
        const slots: VerifiedSlot[] = verified.slots.map((slot) => {
          const latestOfferedVersion = latestOffered.get(slot.expected.externalId);
          const outcome = slot.outcome !== "failure" && latestOfferedVersion !== slot.expected.version
            ? "unfinished" : slot.outcome;
          return { ...slot, latestOfferedVersion, outcome };
        });
        const proof = signReadback({
          fixture: "graph-replay", revision, rate, page: index, tenantId: source.tenantId,
          readerId: source.userId, sourceScopeId: source.sourceScopeId, committedAt: page.committedAt, readAt: new Date().toISOString(),
          graphPayloadHash: page.payloadHash, httpStatus: verified.httpStatus, scope: verified.scope,
          results: slots.map(({ slot, actual, outcome, checks, latestOfferedVersion }) => ({
            slot, actual, outcome, checks, latestOfferedVersion,
          })),
        });
        const ready = performance.now();
        readbacks.push(proof);
        results.set(index, { ready, observationWriteMs, slots, proofHash: proof.sha256 });
        index++;
      } catch (error) {
        failures.set(index, error instanceof Error ? error.message.slice(0, 500) : String(error));
        break;
      }
    }
    workerComplete = true;
  })();
  const sampler = (async () => {
    while (!workerComplete || !feedComplete) {
      const activity = await admin.query<{ blocked: number; held: number }>(
        `SELECT (SELECT count(*)::int FROM pg_stat_activity WHERE usename='finnor_app' AND wait_event_type='Lock') blocked,
           (SELECT count(*)::int FROM pg_locks WHERE locktype IN ('advisory','tuple') AND granted) held`,
      );
      backlog.push({
        atMs: performance.now() - start, pages: offered.length - results.size - failures.size,
        blockedSessions: activity.rows[0]!.blocked, heldAdvisoryOrTupleLocks: activity.rows[0]!.held,
      });
      await delay(200);
    }
  })();
  await Promise.all([producer, worker, sampler]);
  const db = await pgTotals(admin, startLsn);
  const ledger = offered.flatMap((page) => page.expected.map((expected, slot) => {
    const completed = results.get(page.page);
    const entry = completed?.slots[slot];
    const error = failures.get(page.page) ?? null;
    return {
      revision, rate, page: page.page, slot, graphPayloadHash: page.payloadHash,
      committedAt: page.committedAt, expected,
      outcome: entry?.outcome ?? (error ? "failure" : "unfinished") satisfies Outcome,
      actual: entry?.actual ?? null, checks: entry?.checks ?? null, error,
      latestOfferedVersion: entry?.latestOfferedVersion ?? null,
      reason: entry?.outcome === "unfinished" ? "source_version_superseded_before_readback" : !entry && !error ? "unprocessed_at_cutoff" : null,
      proofHash: completed?.proofHash ?? null,
      latencyMs: completed ? completed.ready - page.committed : null,
      completedInWindow: completed ? completed.ready <= offerEnd : false,
    };
  }));
  const correct = ledger.filter((row) => row.outcome === "correct_update" && !row.expected.duplicateDelivery);
  const admitted = correct.filter((row) => row.completedInWindow);
  const p95 = percentile(correct.map((row) => row.latencyMs!), 0.95);
  const lateBacklog = backlog.filter((row) => row.atMs <= windowMs && row.atMs >= 3 * windowMs / 4);
  const midBacklog = backlog.filter((row) => row.atMs <= windowMs / 2 && row.atMs >= windowMs / 4);
  const backlogAtWindowEnd = offered.length - [...results.values()].filter((entry) => entry.ready <= offerEnd).length;
  const counts = {
    correct_update: ledger.filter((row) => row.outcome === "correct_update").length,
    expected_uncertainty: ledger.filter((row) => row.outcome === "expected_uncertainty").length,
    failure: ledger.filter((row) => row.outcome === "failure").length,
    unfinished: ledger.filter((row) => row.outcome === "unfinished").length,
  };
  const stable = counts.failure === 0 && results.size === offered.length
    && backlogAtWindowEnd <= 1 && admitted.length >= (offered.length - 1) * (pageSize - 2)
    && (percentile(lateBacklog.map((row) => row.pages), 0.5) ?? 0) <= (percentile(midBacklog.map((row) => row.pages), 0.5) ?? 0) + 1;
  return {
    ledger, readbacks,
    point: {
      offeredPagesPerMinute: rate, pageSize, windowMs, drainMs, offeredDeliveries: ledger.length,
      offeredUnique: ledger.filter((row) => !row.expected.duplicateDelivery).length,
      counts, correctUnique: correct.length, correctInWindow: admitted.length,
      correctPerMinute: admitted.length * 60_000 / windowMs,
      correctSignedP95Ms: p95, correctSignedSamples: correct.length,
      providerResponseToHandlerReturnP95Ms: percentile([...results.values()].map((row) => row.observationWriteMs), 0.95),
      sourceOfferLatenessP95Ms: percentile(offered.map((row) => row.offeredLateMs), 0.95),
      stable, backlogAtWindowEnd, backlog, graphCalls, graphBytes, ...authCost(), db,
    },
  };
}

async function replayRecovery(admin: pg.Client, source: ReplaySource, revision: string) {
  const page = makePage(0);
  const exactPage = JSON.parse(page.bytes);
  const job = checkpointJob(source);
  const read = () => readObservations(source.token, source, page.expected.map((row) => row.externalId), page.expected.map((row) => row.version));
  let expire = false;
  let graphCalls = 0;
  let graphBytes = 0;
  const observed: Array<{
    stage: string;
    checkpoint: Checkpoint;
    scope: unknown;
    stored: Awaited<ReturnType<typeof read>>;
  }> = [];
  const authCost = installGraph(async (url) => {
    graphCalls++;
    const token = url.searchParams.get("deltatoken");
    if (expire && token === "1") return new Response(null, { status: 410 });
    const response = !expire && token === "0" ? page.bytes
      : expire && !token ? JSON.stringify({ ...exactPage, "@odata.deltaLink": `${graphPath}?deltatoken=recovery-baseline` })
      : expire && token === "recovery-baseline" ? JSON.stringify({ value: [], "@odata.deltaLink": `${graphPath}?deltatoken=recovered` })
      : null;
    if (response === null) throw new Error("Unexpected recovery page or cursor");
    graphBytes += Buffer.byteLength(response);
    return new Response(response, { headers: { "content-type": "application/json" } });
  });
  const capture = async (stage: string) => {
    const [state, coverage, stored] = await Promise.all([
      checkpoint(admin, source), signedCoverage(source.token, source.sourceScopeId), read(),
    ]);
    expect(coverage.status).toBe(200);
    expect(stored).toHaveLength(pageSize - 1);
    observed.push({ stage, checkpoint: state, scope: await coverage.json(), stored });
    return state;
  };
  await admin.query(`
    CREATE FUNCTION finnor_os.test_d01_hold_cursor() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,finnor_os AS $$
    BEGIN
      IF NEW.cursor IS DISTINCT FROM OLD.cursor THEN RAISE EXCEPTION 'fixture interruption before cursor advance'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER test_d01_hold_cursor BEFORE UPDATE ON finnor_os.integration_sync_checkpoints
      FOR EACH ROW EXECUTE FUNCTION finnor_os.test_d01_hold_cursor();
  `);
  try {
    await expect(syncSource(job)).rejects.toThrow(/Failed query/i);
  } finally {
    await admin.query("DROP TRIGGER test_d01_hold_cursor ON finnor_os.integration_sync_checkpoints; DROP FUNCTION finnor_os.test_d01_hold_cursor()");
  }
  expect(await capture("interrupted_before_checkpoint")).toMatchObject({ cursor: { token: `${graphPath}?deltatoken=0` }, status: "degraded" });
  await syncSource(job);
  expect(await capture("replayed_after_interruption")).toMatchObject({ cursor: { token: `${graphPath}?deltatoken=1` }, status: "idle" });
  expect((await verifyPage(source, page)).slots.every((row) => row.outcome !== "failure")).toBe(true);
  expire = true;
  const recovering = { ...job, forceRecovery: true };
  await syncSource(recovering);
  expect(await capture("cursor_expired")).toMatchObject({ cursor: { token: `${graphPath}?deltatoken=1` }, recovery: { cursor: { phase: "recovery" } } });
  await syncSource(recovering);
  expect(await capture("recovery_baseline_committed")).toMatchObject({ cursor: { token: `${graphPath}?deltatoken=1` }, recovery: { cursor: { phase: "catchup" } } });
  await syncSource(recovering);
  expect(await capture("recovery_catchup_complete")).toMatchObject({ cursor: { token: `${graphPath}?deltatoken=recovered`, phase: "incremental" }, recovery: {} });
  const original = observed[0]!.stored.map((row) => row.observation_id).sort();
  for (const stage of observed) expect(stage.stored.map((row) => row.observation_id).sort()).toEqual(original);
  expect(graphCalls).toBe(5);
  return signReadback({
    revision, fixture: "graph-replay", scopeId: source.sourceScopeId, readerId: source.userId,
    graphCalls, graphBytes, ...authCost(), graphPayloadHash: page.payloadHash, expected: page.expected, observed,
  });
}

it.skipIf(!output)("reconciles the open-loop Graph curve against a signed, independent source ledger", async () => {
  const databaseUrl = new URL(process.env.DATABASE_URL ?? "");
  if (databaseUrl.hostname !== "127.0.0.1") throw new Error("Replay requires the disposable loopback PostgreSQL fixture");
  const revision = process.env.D01_REPLAY_REVISION;
  if (!revision) throw new Error("D01_REPLAY_REVISION must identify the measured revision");
  const admin = new pg.Client({ connectionString: databaseUrl.toString() });
  await migrate(databaseUrl.toString());
  await admin.connect();
  try {
    await admin.query("ALTER ROLE finnor_app LOGIN PASSWORD 'finnor_app'");
    await admin.query("SET app.test_vertical_mode = 'explicit'");
    await admin.query("CREATE EXTENSION IF NOT EXISTS pg_stat_statements WITH SCHEMA public");
    databaseUrl.username = "finnor_app";
    databaseUrl.password = "finnor_app";
    vi.stubEnv("DATABASE_URL", databaseUrl.toString());
    vi.stubEnv("AWS_REGION", "us-east-1");
    vi.stubEnv("AUTH_DEV_BYPASS", "0");
    vi.stubEnv("FINNOR_AUTH_PROVIDER", "supabase");
    vi.stubEnv("SUPABASE_URL", issuer);
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "fixture-auth-api-key");
    vi.stubEnv("RATE_LIMIT_BACKEND", "memory");
    vi.stubEnv("RATE_LIMIT_PER_MINUTE", "6000");
    const root = output!;
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "readback-public.pem"), readbackPublicKey);
    const points = [];
    const foreign = await seedReplayIdentity(admin);
    for (const rate of rates) {
      const source = await seedReplaySource(admin);
      const result = await runRate(admin, source, rate, revision);
      points.push(result.point);
      await writeFile(join(root, `ledger-${rate}.jsonl`), result.ledger.map((row) => JSON.stringify(row)).join("\n") + "\n");
      await writeFile(join(root, `readbacks-${rate}.jsonl`), result.readbacks.map((row) => JSON.stringify(row)).join("\n") + "\n");
      await writeFile(join(root, "curve.json"), JSON.stringify({
        revision, runtime: process.version, graphQuotaPerSecond, graphResponseMs, workers: 1,
        postgresMaxConnections: (await admin.query("SHOW max_connections")).rows[0].max_connections,
        points,
      }, null, 2) + "\n");
      expect(result.point.counts.failure, JSON.stringify(result.ledger.find((row) => row.outcome === "failure"))).toBe(0);
      expect(result.point.offeredDeliveries).toBe(Object.values(result.point.counts).reduce((sum, count) => sum + count, 0));
      if (rate === rates[0]) {
        const parts = source.token.split(".");
        const signature = parts[2]!;
        parts[2] = (signature[0] === "A" ? "B" : "A") + signature.slice(1);
        expect((await signedCoverage(parts.join("."), source.sourceScopeId)).status).toBe(401);
        const denied = await signedCoverage(foreign.token, source.sourceScopeId);
        expect(denied.status).toBe(200);
        expect(await denied.json()).toMatchObject({ sourceCoverage: [] });
        expect(await readObservations(foreign.token, source, makePage(0).expected.map((row) => row.externalId), makePage(0).expected.map((row) => row.version))).toEqual([]);
        const positive = await checkpoint(admin, source);
        expect(positive.status).toBe("idle");
        await writeFile(join(root, "visibility.json"), JSON.stringify(signReadback({ invalidSignatureStatus: 401, foreignScopeCount: 0, foreignObservationCount: 0, checkpoint: positive }), null, 2));
      }
    }
    const recoveryProof = await replayRecovery(admin, await seedReplaySource(admin), revision);
    await writeFile(join(root, "recovery.json"), JSON.stringify(recoveryProof, null, 2));
  } finally {
    clearMicrosoftGraphTokenCache();
    setMicrosoftIdentityTestOverrides({ stsSender: null, fetch: null });
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await closePool();
    await admin.end();
  }
}, 300_000);
