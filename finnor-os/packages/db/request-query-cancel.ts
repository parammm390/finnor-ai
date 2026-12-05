import pg from "pg";

interface CancelConnection extends pg.Connection {
  connect(path: string): void;
  connect(port: number, host: string): void;
  requestSsl(): void;
  cancel(pid: number, key: number): void;
}

function supportsCancellation(connection: pg.Connection): connection is CancelConnection {
  return "connect" in connection && typeof connection.connect === "function"
    && "requestSsl" in connection && typeof connection.requestSsl === "function"
    && "cancel" in connection && typeof connection.cancel === "function";
}

/** A PostgreSQL CancelRequest uses the physical client's startup key and a
 * separate socket. It needs neither another pool slot nor a privileged query. */
export function cancelRequestQuery(client: pg.PoolClient): Promise<boolean> {
  const pid: unknown = Reflect.get(client, "processID");
  const key: unknown = Reflect.get(client, "secretKey");
  const host: unknown = Reflect.get(client, "host");
  const port: unknown = Reflect.get(client, "port");
  const ssl: unknown = Reflect.get(client, "ssl");
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff
    || typeof key !== "number" || !Number.isInteger(key) || key < -0x80000000 || key > 0x7fffffff
    || typeof host !== "string" || typeof port !== "number") return Promise.resolve(false);

  const secure = ssl === true || (typeof ssl === "object" && ssl !== null);
  // Reuse pg's wire encoding and trust configuration. In particular, a TLS
  // database gets a TLS cancel socket before the startup key is sent.
  const connection = new pg.Connection({ ssl: secure ? ssl : false });
  if (!supportsCancellation(connection)) return Promise.resolve(false);
  return new Promise(resolve => {
    let sent = false;
    const finish = (confirmed: boolean) => { clearTimeout(timer); resolve(confirmed); };
    const timer = setTimeout(() => { finish(false); connection.stream.destroy(); }, 250);
    const send = () => { connection.cancel(pid, key); sent = true; };
    connection.once("connect", secure ? () => connection.requestSsl() : send);
    if (secure) connection.once("sslconnect", send);
    connection.once("error", () => { finish(false); connection.stream.destroy(); });
    connection.once("end", () => finish(sent));
    if (host.startsWith("/")) connection.connect(`${host}/.s.PGSQL.${port}`);
    else connection.connect(port, host);
  });
}
