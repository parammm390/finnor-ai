/** Identical, opt-in client-side probes for the K01–K11 replay.
 * No pool or connection is created here. Query duration includes driver queue,
 * network, server execution and lock waits; it is not server CPU or lock time.
 * CPU windows are process-wide and may overlap across handlers. Never sum them
 * as exclusive handler CPU. Resource-interval CPU samples do not overlap.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { errorMonitor } from 'node:events';
import { Server, type IncomingMessage, type ServerResponse } from 'node:http';
import pg from 'pg';

export interface TraceContext {
  traceId?: string;
  offerId?: string;
  jobId?: string;
  tenantId?: string;
  workClass?: string;
  operation?: string;
}
export type ProbeFields = Record<string, string | number | boolean | null>;
export interface ProbeEvent {
  schema: 'finnor.k01-k11.probe.v1';
  processLabel: string;
  pid: number;
  sequence: number;
  monotonicMs: number;
  utcMs: number;
  kind: string;
  context: TraceContext;
  fields: ProbeFields;
}
interface DurationSummary { count: number; totalMs: number; minimumMs: number; maximumMs: number }
export interface ProbeSnapshot {
  processLabel: string;
  pid: number;
  timeOriginMs: number;
  elapsedMs: number;
  events: number;
  retained: number;
  overwrittenRetainedEvents: number;
  sinkFailures: number;
  pendingQueries: number;
  openTransactions: number;
  kindCounts: Record<string, number>;
  queryDurations: Record<string, DurationSummary>;
  processCpuMicros: { user: number; system: number };
  memory: NodeJS.MemoryUsage;
}
export interface ProbeOptions {
  processLabel: string;
  /** Synchronous, non-blocking sink; e.g. the harness's bounded IPC stream. */
  sink?: (event: ProbeEvent) => void;
  /** Bounded raw-event retention; default 0 with a sink, otherwise 2048. */
  retainLimit?: number;
  /** Process resource samples, not database polling. Zero disables the timer. */
  resourceIntervalMs?: number;
}
export interface ProbeController {
  snapshot(): ProbeSnapshot;
  drain(): ProbeEvent[];
  stop(): ProbeSnapshot;
}

const trace = new AsyncLocalStorage<TraceContext>();
let traceSequence = 0;
let active: { emit: (kind: string, fields: ProbeFields, context?: TraceContext) => void; controller: ProbeController } | null = null;
let incomingHttpRestore: (() => void) | null = null;

/** Nested scopes inherit correlation while replacing explicitly supplied keys. */
export function runWithTrace<T>(context: TraceContext, invoke: () => T): T {
  const parent = trace.getStore();
  const merged = { ...parent, ...context };
  merged.traceId ??= `${process.pid}:${++traceSequence}`;
  return trace.run(merged, invoke);
}

export function recordProbe(kind: string, fields: ProbeFields = {}): void {
  active?.emit(kind, fields, trace.getStore());
}

export async function measureProbe<T>(kind: string, invoke: () => Promise<T>, fields: ProbeFields = {}): Promise<T> {
  const started = performance.now();
  try {
    const result = await invoke();
    recordProbe(kind, { ...fields, durationMs: performance.now() - started, ok: true });
    return result;
  } catch (error) {
    recordProbe(kind, { ...fields, durationMs: performance.now() - started, ok: false, ...errorFields(error) });
    throw error;
  }
}

export async function observeHandler<T>(context: TraceContext, invoke: () => Promise<T>): Promise<T> {
  return runWithTrace(context, async () => {
    const started = performance.now();
    const cpu = process.cpuUsage();
    recordProbe('handler.start');
    let ok = false;
    try { const result = await invoke(); ok = true; return result; }
    finally {
      const used = process.cpuUsage(cpu);
      recordProbe('handler.end', {
        ok, durationMs: performance.now() - started,
        cpuUserProcessSharedMicros: used.user, cpuSystemProcessSharedMicros: used.system,
        cpuAccounting: 'process_shared_overlapping_window',
      });
    }
  });
}

/** Bind a known frozen offer to the actual incoming HTTP handler's async scope.
 * The harness resolver must return null for requests outside its offer map.
 * No URL, headers, authorization data or request/response body is recorded.
 */
export function installIncomingHttpProbe(
  resolveContext: (request: IncomingMessage) => TraceContext | null,
): () => void {
  if (incomingHttpRestore) throw new Error('K01–K11 incoming HTTP probes are already installed');
  const prototype = Server.prototype as unknown as { emit: AnyFunction };
  const originalEmit = prototype.emit;
  const wrappedEmit: AnyFunction = function (event: string | symbol, ...args: unknown[]) {
    if (event !== 'request') return Reflect.apply(originalEmit, this, [event, ...args]);
    const request = args[0] as IncomingMessage, response = args[1] as ServerResponse;
    let context: TraceContext | null;
    try { context = resolveContext(request); }
    catch { recordProbe('http.context.resolve_error', { ok: false }); return Reflect.apply(originalEmit, this, [event, ...args]); }
    if (!context) return Reflect.apply(originalEmit, this, [event, ...args]);
    return runWithTrace(context, () => {
      const requestContext = trace.getStore(), started = performance.now(), cpu = process.cpuUsage();
      const method = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].includes(request.method ?? '') ? request.method! : 'OTHER';
      let finished = false;
      const finish = (responseFinished: boolean) => {
        if (finished) return;
        finished = true; response.removeListener('finish', onFinish); response.removeListener('close', onClose);
        const used = process.cpuUsage(cpu);
        active?.emit('http.request.end', { durationMs: performance.now() - started,
          statusCode: response.statusCode, responseFinished,
          cpuUserProcessSharedMicros: used.user, cpuSystemProcessSharedMicros: used.system,
          cpuAccounting: 'process_shared_overlapping_window' }, requestContext);
      };
      const onFinish = () => finish(true), onClose = () => finish(false);
      response.once('finish', onFinish); response.once('close', onClose);
      recordProbe('http.request.start', { method });
      try { return Reflect.apply(originalEmit, this, [event, ...args]); }
      catch (error) { finish(false); throw error; }
    });
  };
  const restore = () => {
    if (prototype.emit === wrappedEmit) prototype.emit = originalEmit;
    if (incomingHttpRestore === restore) incomingHttpRestore = null;
  };
  prototype.emit = wrappedEmit;
  incomingHttpRestore = restore;
  return restore;
}

function errorFields(error: unknown): ProbeFields {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
  // Error messages can contain SQL and values. Only a validated SQLSTATE escapes.
  return /^[A-Z0-9]{5}$/.test(code) ? { sqlState: code } : {};
}

function publicContext(context: TraceContext): TraceContext {
  const result: TraceContext = {};
  for (const key of ['traceId', 'offerId', 'jobId', 'tenantId', 'workClass', 'operation'] as const) {
    if (typeof context[key] === 'string') result[key] = context[key];
  }
  return result;
}

interface SqlInfo { category: string; fingerprint: string; normalized: string }
function sqlInfo(value: unknown): SqlInfo {
  const text = typeof value === 'string' ? value :
    value && typeof value === 'object' && 'text' in value && typeof value.text === 'string' ? value.text : '';
  const normalized = text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\r\n]*/g, ' ')
    .replace(/(\$(?:[A-Za-z_][A-Za-z_0-9]*)?\$)[\s\S]*?\1/g, '?')
    .replace(/'(?:[^']|'')*'/g, '?').replace(/\b\d+(?:\.\d+)?\b/g, '?').replace(/\s+/g, ' ').trim();
  const upper = text.toUpperCase();
  let category = 'other';
  if (/^\s*(BEGIN|START\s+TRANSACTION)\b/i.test(normalized)) category = 'transaction.begin';
  else if (/^\s*COMMIT\b/i.test(normalized)) category = 'transaction.commit';
  else if (/^\s*ROLLBACK\b/i.test(normalized)) category = 'transaction.rollback';
  else if (upper.includes('PG_STAT_ACTIVITY')) category = 'observer.activity_sample';
  else if (upper.includes('COMPUTE_RESOURCE_LEASES') && upper.includes('INSERT INTO')) category = 'governor.allocate';
  else if (upper.includes('COMPUTE_RESOURCE_POLICIES') && upper.includes('FOR UPDATE')) category = 'governor.policy_lock';
  else if (upper.includes('COMPUTE_RESOURCE_LEASES') && /COUNT\s*\(/i.test(text)) category = 'governor.active_count';
  else if (upper.includes('COMPUTE_RESOURCE_POLICIES') && upper.includes('UPDATE')) category = 'governor.fence_update';
  else if (upper.includes('COMPUTE_RESOURCE_LEASES') && upper.includes('RELEASED_AT=')) category = 'governor.release';
  else if (upper.includes('COMPUTE_RESOURCE_LEASES')) category = 'governor.renew_or_inspect';
  else if (upper.includes('FROM COMPUTE_TENANT_CLAIM_STATE')) category = 'queue.claim.select';
  else if (upper.includes('UPDATE JOBS') && /STATUS\s*=\s*'RUNNING'/i.test(text)) category = 'queue.claim.update';
  else if (upper.includes('JOB_DELIVERY_ATTEMPTS')) category = 'queue.delivery_or_finish';
  else if (upper.includes('UPDATE COMPUTE_TENANT_CLAIM_STATE')) category = 'queue.fair_cursor';
  else if (upper.includes('COMPUTE_PLANE_CUTOVER')) category = 'queue.cutover';
  else if (/FROM\s+JOBS/i.test(text) && upper.includes('SKIP LOCKED')) category = 'queue.claim_or_recovery';
  else if (upper.includes('SET_CONFIG(') || /^\s*SET\b/i.test(text)) category = 'transaction.setup';
  else if (/^\s*(SELECT|WITH)\b/i.test(normalized)) category = 'application.read';
  else if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(normalized)) category = 'application.write';
  return { category, fingerprint: createHash('sha256').update(normalized).digest('hex').slice(0, 24), normalized };
}

type AnyFunction = (this: any, ...args: any[]) => any;
interface Transaction { id: string; started: number; context: TraceContext; queryCount: number; queryMs: number }
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

export function installProbes(options: ProbeOptions): ProbeController {
  if (active) throw new Error('K01–K11 probes are already installed in this process');
  const started = performance.now(), initialCpu = process.cpuUsage();
  const retainLimit = Math.max(0, Math.min(100_000, Math.trunc(options.retainLimit ?? (options.sink ? 0 : 2048))));
  const retained: ProbeEvent[] = [];
  let retainedHead = 0, overwritten = 0, sequence = 0, sinkFailures = 0, pendingQueries = 0, stopped = false;
  let transactionSequence = 0;
  const transactions = new Map<object, Transaction>();
  const kinds: Record<string, number> = Object.create(null);
  const queryDurations: Record<string, DurationSummary> = Object.create(null);
  const sqlCache = new Map<string, SqlInfo>();
  const poolPrototype = pg.Pool.prototype as unknown as { connect: AnyFunction };
  const clientPrototype = pg.Client.prototype as unknown as { query: AnyFunction };
  const originalConnect = poolPrototype.connect, originalQuery = clientPrototype.query;

  function emit(kind: string, fields: ProbeFields, context: TraceContext = {}): void {
    if (stopped) return;
    const event: ProbeEvent = { schema: 'finnor.k01-k11.probe.v1', processLabel: options.processLabel,
      pid: process.pid, sequence: ++sequence, monotonicMs: performance.now(), utcMs: Date.now(),
      kind, context: publicContext(context), fields };
    kinds[kind] = (kinds[kind] ?? 0) + 1;
    if (retainLimit) {
      if (retained.length < retainLimit) retained.push(event);
      else { retained[retainedHead] = event; retainedHead = (retainedHead + 1) % retainLimit; overwritten++; }
    }
    try { options.sink?.(event); } catch { sinkFailures++; }
  }
  function backendPid(client: any): number | null { return Number.isInteger(client?.processID) ? client.processID : null; }
  function poolFields(pool: any): ProbeFields {
    return { poolMax: Number(pool.options?.max ?? 0), poolTotal: Number(pool.totalCount ?? 0),
      poolIdle: Number(pool.idleCount ?? 0), poolWaiting: Number(pool.waitingCount ?? 0) };
  }
  function withContext<T>(context: TraceContext | undefined, invoke: () => T): T {
    return context ? trace.run(context, invoke) : invoke();
  }

  const wrappedConnect: AnyFunction = function (...args: unknown[]) {
    const pool = this, context = trace.getStore(), began = performance.now(), before = poolFields(pool);
    let finished = false;
    const finish = (error?: unknown, client?: unknown) => {
      if (finished) return; finished = true;
      emit('pg.pool.acquire', { ...poolFields(pool), poolTotalAtStart: before.poolTotal,
        poolIdleAtStart: before.poolIdle, poolWaitingAtStart: before.poolWaiting,
        durationMs: performance.now() - began,
        backendPid: backendPid(client), ok: !error, ...errorFields(error) }, context);
    };
    const callback = args[0];
    if (typeof callback === 'function') {
      args[0] = function (this: unknown, error: unknown, client: unknown, release: unknown) {
        finish(error, client);
        return withContext(context, () => Reflect.apply(callback, this, [error, client, release]));
      };
    }
    try {
      const result = Reflect.apply(originalConnect, pool, args);
      return result && typeof result.then === 'function' ? result.then(
        (client: unknown) => { finish(undefined, client); return client; },
        (error: unknown) => { finish(error); throw error; },
      ) : result;
    } catch (error) { finish(error); throw error; }
  };

  const wrappedQuery: AnyFunction = function (...args: any[]) {
    const client = this, context = trace.getStore();
    const text = typeof args[0] === 'string' ? args[0] : args[0]?.text;
    let info = typeof text === 'string' ? sqlCache.get(text) : undefined;
    if (!info) {
      info = sqlInfo(args[0]);
      if (typeof text === 'string' && text.length < 65_536) {
        if (sqlCache.size >= 512) sqlCache.delete(sqlCache.keys().next().value!);
        sqlCache.set(text, info);
      }
    }
    const sql = info, began = performance.now();
    let finished = false;
    pendingQueries++;
    const finish = (error?: unknown, result?: any) => {
      if (finished) return; finished = true; pendingQueries--;
      const durationMs = performance.now() - began;
      if (context && sql.category.startsWith('queue.claim')) {
        const row = result?.rows?.[0];
        if (typeof row?.id === 'string' && uuid.test(row.id)) context.jobId = row.id;
        if (typeof row?.tenantId === 'string' && uuid.test(row.tenantId)) context.tenantId = row.tenantId;
      }
      const results = Array.isArray(result) ? result : [result];
      const commands = results.map(item => item?.command).filter((command): command is string => typeof command === 'string');
      if (!error && commands.includes('BEGIN') && !transactions.has(client)) {
        transactions.set(client, { id: `${process.pid}:tx:${++transactionSequence}`, started: began,
          context: context ?? {}, queryCount: 0, queryMs: 0 });
      }
      const transaction = transactions.get(client);
      if (transaction) { transaction.queryCount++; transaction.queryMs += durationMs; }
      const aggregate = queryDurations[sql.category] ??= { count: 0, totalMs: 0, minimumMs: Infinity, maximumMs: 0 };
      aggregate.count++; aggregate.totalMs += durationMs;
      aggregate.minimumMs = Math.min(aggregate.minimumMs, durationMs); aggregate.maximumMs = Math.max(aggregate.maximumMs, durationMs);
      emit('pg.query', { category: sql.category, fingerprint: sql.fingerprint, durationMs,
        backendPid: backendPid(client), transactionId: transaction?.id ?? null,
        rowCount: results.reduce((count, item) => count + (Number.isFinite(item?.rowCount) ? Number(item.rowCount) : 0), 0),
        ok: !error, ...errorFields(error) }, context);
      const terminal = commands.findLast(command => command === 'COMMIT' || command === 'ROLLBACK');
      if (!error && terminal && transaction) {
        emit('pg.transaction', { transactionId: transaction.id, backendPid: backendPid(client),
          durationMs: performance.now() - transaction.started, queryCount: transaction.queryCount,
          clientQueryMs: transaction.queryMs, outcome: terminal.toLowerCase() }, transaction.context);
        transactions.delete(client);
      }
    };
    // Preserve node-postgres callback APIs, including a callback in a plain config.
    const callbackIndex = typeof args[args.length - 1] === 'function' ? args.length - 1 : -1;
    const submittable = typeof args[0]?.submit === 'function';
    if (callbackIndex >= 0 && !(submittable && args[0]?.callback)) {
      const callback = args[callbackIndex];
      args[callbackIndex] = function (this: unknown, error: unknown, result: unknown) {
        finish(error, result);
        return withContext(context, () => Reflect.apply(callback, this, [error, result]));
      };
    } else if (!submittable && typeof args[0]?.callback === 'function') {
      const config = args[0], callback = config.callback;
      args[0] = { ...config, callback: function (this: unknown, error: unknown, result: unknown) {
        finish(error, result);
        return withContext(context, () => Reflect.apply(callback, this, [error, result]));
      } };
    } else if (submittable && args[0]?.callback) {
      // Custom query objects own callback/stream lifecycle. Do not mutate them.
      pendingQueries--;
      emit('pg.query.unmeasured', { category: sql.category, fingerprint: sql.fingerprint,
        reason: 'custom_submittable_callback', backendPid: backendPid(client) }, context);
      return Reflect.apply(originalQuery, client, args);
    }
    try {
      const result = Reflect.apply(originalQuery, client, args);
      if (result && typeof result.then === 'function') return result.then(
        (value: unknown) => { finish(undefined, value); return value; },
        (error: unknown) => { finish(error); throw error; },
      );
      if (submittable && result && typeof result.once === 'function') {
        // errorMonitor observes without swallowing an otherwise unhandled error.
        const onError = (error: unknown) => { result.removeListener('end', onEnd); finish(error); };
        const onEnd = (value: unknown) => { result.removeListener(errorMonitor, onError); finish(undefined, value); };
        result.once(errorMonitor, onError); result.once('end', onEnd);
      }
      return result;
    } catch (error) { finish(error); throw error; }
  };

  let resourceAt = started, resourceCpu = initialCpu;
  const resourceSample = () => {
    const now = performance.now(), cpuNow = process.cpuUsage(), memory = process.memoryUsage();
    const used = { user: cpuNow.user - resourceCpu.user, system: cpuNow.system - resourceCpu.system };
    resourceCpu = cpuNow;
    emit('process.resource_interval', { durationMs: now - resourceAt, cpuUserMicros: used.user,
      cpuSystemMicros: used.system, rssBytes: memory.rss, heapUsedBytes: memory.heapUsed,
      heapTotalBytes: memory.heapTotal, externalBytes: memory.external,
      cpuAccounting: 'process_shared_nonoverlapping_interval' });
    resourceAt = now;
  };
  const intervalMs = options.resourceIntervalMs ?? 1000;
  const timer = intervalMs > 0 ? setInterval(resourceSample, Math.max(10, intervalMs)) : undefined;
  timer?.unref();
  const controller: ProbeController = {
    snapshot: () => ({ processLabel: options.processLabel, pid: process.pid, timeOriginMs: performance.timeOrigin,
      elapsedMs: performance.now() - started, events: sequence, retained: retained.length,
      overwrittenRetainedEvents: overwritten, sinkFailures, pendingQueries, openTransactions: transactions.size,
      kindCounts: { ...kinds }, queryDurations: Object.fromEntries(Object.entries(queryDurations).map(([key, value]) => [key, { ...value }])),
      processCpuMicros: process.cpuUsage(initialCpu), memory: process.memoryUsage() }),
    drain: () => {
      const result = retainedHead ? [...retained.slice(retainedHead), ...retained.slice(0, retainedHead)] : [...retained];
      retained.length = 0; retainedHead = 0; return result;
    },
    stop: () => {
      if (!stopped) {
        if (timer) clearInterval(timer);
        resourceSample();
        if (poolPrototype.connect === wrappedConnect) poolPrototype.connect = originalConnect;
        if (clientPrototype.query === wrappedQuery) clientPrototype.query = originalQuery;
        stopped = true;
        if (active?.controller === controller) active = null;
      }
      return controller.snapshot();
    },
  };
  poolPrototype.connect = wrappedConnect;
  clientPrototype.query = wrappedQuery;
  active = { emit, controller };
  emit('probe.installed', {
    timeOriginMs: performance.timeOrigin, retainLimit, resourceIntervalMs: intervalMs,
    queryTiming: 'client_round_trip_including_driver_queue_network_server_and_locks',
    lockTiming: 'unmeasured_unless_explicitly_sampled_or_server_logged',
    handlerCpu: 'process_shared_overlapping_windows_not_exclusive_cpu',
  });
  return controller;
}

/** Samples using a caller-owned existing connection. This consumes that client's
 * normal database capacity and is reported separately from workload SQL. It is
 * an instantaneous sample, never a measured duration or an exhaustive lock log.
 */
export async function sampleDatabaseWaits(client: Pick<pg.Client, 'query'>): Promise<void> {
  return runWithTrace({ operation: 'probe.lock_sample' }, async () => {
    const result = await client.query<{
      backend_pid: number; state: string | null; wait_event_type: string | null;
      wait_event: string | null; blocking_count: number; sampled_utc_ms: string;
    }>(`SELECT pid AS backend_pid,state,wait_event_type,wait_event,
               cardinality(pg_blocking_pids(pid)) AS blocking_count,
               (extract(epoch FROM clock_timestamp())*1000)::numeric::text AS sampled_utc_ms
          FROM pg_stat_activity
         WHERE datname=current_database() AND pid<>pg_backend_pid()`);
    for (const row of result.rows) recordProbe('pg.wait_sample', {
      backendPid: row.backend_pid, state: row.state, waitEventType: row.wait_event_type,
      waitEvent: row.wait_event, blockingCount: row.blocking_count,
      sampledUtcMs: Number(row.sampled_utc_ms), measurement: 'instantaneous_sample_no_duration',
    });
  });
}
