import pg from "pg";
import { pgConnectionConfig } from "@finnor/db";
import { getLogger } from "@finnor/tools";

const channel = "finnor_scheduler_deadline";
const election = "SELECT pg_try_advisory_lock(hashtextextended('finnor:proactive-scheduler',0)) AS elected";

/** Notifications are hints from committed owners. Recheck durable state on
 * reconnect and on the regular sweep, even if every notification was lost. */
export function listenForSchedulerDeadlines(wake: () => void, reconnected: () => void = wake,
  options: { coordinate?: boolean; onUnavailable?: () => void; modeledHeartbeat?: boolean } = {}) {
  let connection: pg.Client | undefined;
  let connected = false;
  let elected = false;
  let lastProof = 0;
  let pendingProof: Promise<boolean> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let lastDelay = 0;
  let stopped = false;
  let ready!: () => void;
  const listening = new Promise<void>(resolve => { ready = resolve; });

  function pulse(): Promise<boolean> {
    if (pendingProof) return pendingProof;
    const client = connection;
    if (!client || !connected || stopped) return Promise.resolve(false);
    const prior = elected;
    // An empty query still receives PostgreSQL's ReadyForQuery on this
    // connection. It checks the elected session without executing a scan.
    pendingProof = client.query<{ elected?: boolean }>(prior ? "" : election)
      .then(result => {
        if (connection !== client || stopped) return false;
        elected = prior || result.rows[0]?.elected === true;
        lastProof = Date.now();
        if (!prior && elected) wake();
        return elected;
      })
      .catch(() => {
        if (connection === client && !stopped) void client.end().catch(() => undefined);
        return false;
      })
      .finally(() => { pendingProof = undefined; });
    return pendingProof;
  }

  async function connect() {
    const url = process.env.POSTGRES_URL_NON_POOLING ?? process.env.DATABASE_URL ?? process.env.POSTGRES_URL;
    if (!url) throw new Error("Scheduler notifications require a direct PostgreSQL URL");
    const client = new pg.Client({ ...pgConnectionConfig(url), application_name: "finnor-scheduler-deadlines",
      connectionTimeoutMillis: 5_000, query_timeout: 5_000 });
    connection = client;
    const reconnect = (error?: Error) => {
      if (stopped || connection !== client) return;
      connection = undefined;
      connected = false;
      elected = false;
      options.onUnavailable?.();
      void client.end().catch(() => undefined);
      if (error) getLogger().warn({ error: error.message }, "[scheduler] deadline listener disconnected");
      lastDelay = Math.min(30_000, Math.max(1_000, lastDelay * 2));
      retry = setTimeout(() => { void connect(); }, lastDelay);
    };
    client.on("notification", event => { if (event.channel === channel && connection === client) wake(); });
    client.on("error", reconnect);
    client.on("end", reconnect);
    try {
      await client.connect();
      await client.query(`LISTEN ${channel}`);
      if (connection !== client || stopped) return;
      connected = true;
      if (options.coordinate) await pulse();
      if (connection !== client || stopped) return;
      lastDelay = 0;
      ready();
      reconnected();
    } catch (error) {
      reconnect(error instanceof Error ? error : new Error(String(error)));
    }
  }

  void connect().catch(error => {
    options.onUnavailable?.();
    getLogger().warn({ error: String(error) }, "[scheduler] deadline listener unavailable");
  });
  const heartbeat = options.coordinate && !options.modeledHeartbeat ? setInterval(() => { void pulse(); }, 30_000) : undefined;
  return {
    listening,
    pulse,
    isCoordinator: () => !stopped && connected && elected && Date.now() - lastProof < 90_000,
    async stop() {
      stopped = true;
      clearTimeout(retry);
      clearInterval(heartbeat);
      const current = connection;
      connection = undefined;
      await current?.end().catch(() => undefined);
    },
  };
}
