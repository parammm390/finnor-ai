import pg from "pg";
import { pgConnectionConfig } from "@finnor/db";

const channel = "finnor_ready_objective_jobs";

/** Hints only. The worker continues polling leased, durable jobs during start,
 * reconnect and after a missed notification. The session carries no Work data. */
export function listenForReadyObjectiveJobs(wake: () => void): () => Promise<void> {
  const currentUrl = () => process.env.POSTGRES_URL_NON_POOLING ?? process.env.DATABASE_URL ?? process.env.POSTGRES_URL;
  if (!currentUrl()) return async () => {};
  let stop = false;
  let client: pg.Client | undefined;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let retryMs = 1_000;
  let closing: Promise<void> | undefined;

  const connect = async () => {
    if (stop) return;
    // Never reconnect with the credential captured before a rotation.
    const url = currentUrl();
    if (!url) return; // durable polling is still authoritative
    const session = new pg.Client({
      ...pgConnectionConfig(url), application_name: "finnor-worker-ready-jobs", connectionTimeoutMillis: 5_000,
    });
    client = session;
    const disconnected = () => {
      if (client !== session) return;
      client = undefined;
      closing = session.end().catch(() => undefined);
      if (!stop) {
        reconnect = setTimeout(() => { void connect(); }, retryMs);
        reconnect.unref();
        retryMs = Math.min(30_000, retryMs * 2);
      }
    };
    session.on("notification", event => { if (!stop && client === session && event.channel === channel) wake(); });
    session.on("error", disconnected);
    session.once("end", disconnected);
    try {
      await session.connect();
      await session.query(`LISTEN ${channel}`);
      if (client === session) {
        retryMs = 1_000;
        wake();
      }
    } catch {
      disconnected();
    }
  };
  void connect();
  return async () => {
    stop = true;
    clearTimeout(reconnect);
    const session = client;
    client = undefined;
    await session?.end().catch(() => undefined);
    await closing;
  };
}
