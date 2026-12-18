import { createServer, type Server } from "node:http";
import { installedDevelopmentRuntime, assertInstalledDevelopmentSchema } from "../../packages/private-equity/src/institution-program/installed-runtime";
import { installServiceClockControl } from "./development-service-clock";

export type DevelopmentRoute = { parts: string[]; source: string; sha256: string;
  load: () => Promise<Record<string, unknown>> };

/** Hosts the actual API handlers in the explicitly disposable development
 * installation. Authentication, authority, SQL and commands remain their owners. */
export async function startDevelopmentApi(routes: DevelopmentRoute[]): Promise<Server> {
  if (process.env.NODE_ENV === "production" || process.env.FINNOR_ENVIRONMENT === "production"
      || process.env.FINNOR_P4_PROFILE !== "ordinary_disposable" || process.env.AUTH_DEV_BYPASS !== "0")
    throw Error("X1_COMPILED_DEVELOPMENT_PROFILE_REQUIRED");
  const installed = installedDevelopmentRuntime(true)!;
  const database = new URL(process.env.DATABASE_URL ?? "");
  if (!["127.0.0.1", "localhost", "[::1]"].includes(database.hostname)) throw Error("X1_LOOPBACK_DATABASE_REQUIRED");
  const auth = new URL(process.env.SUPABASE_URL ?? "");
  if (!["127.0.0.1", "localhost", "[::1]"].includes(auth.hostname)
      || !process.env.SUPABASE_SERVICE_ROLE_KEY) throw Error("X1_CONFIGURED_LOCAL_AUTH_SERVICE_REQUIRED");
  const { getPool } = await import("@finnor/db");
  const role = (await getPool().query(`SELECT current_user,rolsuper,rolbypassrls,
    pg_has_role('finnor_app','finnor_worker','MEMBER') app_inherits_worker
    FROM pg_roles WHERE rolname=current_user`)).rows[0];
  if (!role || role.current_user !== "finnor_app" || role.rolsuper || role.rolbypassrls || role.app_inherits_worker)
    throw Error("X1_RESTRICTED_COMPILED_APP_ROLE_REQUIRED");
  assertInstalledDevelopmentSchema((await getPool().query('SELECT name FROM finnor_os._migrations ORDER BY name')).rows.map(row => row.name), installed);
  const sourcePins = new Map(installed.manifest.files.map(pin => [pin.path, pin.sha256]));
  for (const route of routes) if (sourcePins.get(route.source) !== route.sha256)
    throw Error("X1_COMPILED_ROUTE_SOURCE_MISMATCH");
  const mountedW3 = Boolean(installed.manifest.entrypoints.w3Frontend);
  if (mountedW3) {
    // The installed WORLD deep link loads these handlers before it can render
    // the original fulfillment record. Load their code before announcing readiness.
    for (const path of ["me", "works/[id]", "company-brain/[operation]", "real-world-services/[operation]"]) {
      const route = routes.find(candidate => candidate.source === `finnor-os/apps/api/app/api/${path}/route.ts`);
      if (!route) throw Error("W3_INSTALLED_MOUNTED_ROUTE_REQUIRED:" + path);
      await route.load();
    }
  }
  let pendingCustody: Promise<void> | null = null;
  const verifyMountedCustody = () => {
    // Requests that have arrived before validation starts use the same fresh
    // walk. No request can reuse a completed validation.
    pendingCustody ??= new Promise<void>((resolve, reject) => {
      setImmediate(() => {
        pendingCustody = null;
        try { installedDevelopmentRuntime(true); resolve(); }
        catch (error) { reject(error); }
      });
    });
    return pendingCustody;
  };
  let activeRequests = 0;
  if (process.env.FINNOR_W3_SERVICE_CLOCK_IPC === "1") {
    if (!mountedW3) throw Error("W3_SERVICE_CLOCK_REQUIRES_MOUNTED_INSTALLATION");
    installServiceClockControl(() => activeRequests === 0);
  }
  const api = createServer(async (request, response) => {
    activeRequests++;
    const controller = new AbortController();
    const disconnect = () => { if (!response.writableFinished) controller.abort(); };
    response.once("close", disconnect);
    try {
      if (mountedW3) await verifyMountedCustody();
      else installedDevelopmentRuntime(true);
      const url = new URL(request.url ?? "/", "http://127.0.0.1"), method = request.method ?? "GET";
      if (!url.pathname.startsWith("/api/")) { response.writeHead(404); response.end("{}"); return; }
      const parts = url.pathname.slice(5).split("/").map(decodeURIComponent);
      let selected: { route: DevelopmentRoute; params: Record<string, unknown> } | undefined;
      for (const route of routes) {
        const params: Record<string, unknown> = {}; let at = 0, matches = true;
        for (const part of route.parts) {
          if (part.startsWith("[[...")) { params[part.slice(5, -2)] = parts.slice(at); at = parts.length; break; }
          if (part.startsWith("[...")) {
            if (at >= parts.length) { matches = false; break; }
            params[part.slice(4, -1)] = parts.slice(at); at = parts.length; break;
          }
          if (at >= parts.length) { matches = false; break; }
          if (part.startsWith("[")) params[part.slice(1, -1)] = parts[at];
          else if (part !== parts[at]) { matches = false; break; }
          at++;
        }
        if (matches && at === parts.length) { selected = { route, params }; break; }
      }
      if (!selected) { response.writeHead(404); response.end("{}"); return; }
      const module = await selected.route.load();
      const handler = module[method] as ((r: Request, c: { params: Promise<Record<string, unknown>> }) => Promise<Response>) | undefined;
      if (!handler) { response.writeHead(405); response.end("{}"); return; }
      const chunks: Buffer[] = []; let length = 0;
      for await (const chunk of request) {
        length += chunk.length; if (length > 8 * 1024 * 1024) throw Error("X1_DEVELOPMENT_HTTP_BODY_BOUND");
        chunks.push(Buffer.from(chunk));
      }
      const headers = new Headers();
      for (const [key, value] of Object.entries(request.headers)) {
        if (typeof value === "string") headers.set(key, value);
        else if (Array.isArray(value)) for (const item of value) headers.append(key, item);
      }
      const result = await handler(new Request(url, { method, headers, signal: controller.signal,
        ...(!["GET", "HEAD"].includes(method) ? { body: Buffer.concat(chunks) } : {}) }),
      { params: Promise.resolve(selected.params) });
      if (response.destroyed) return;
      const out: Record<string, string> = {}; result.headers.forEach((value, key) => { out[key] = value; });
      response.writeHead(result.status, out); response.end(Buffer.from(await result.arrayBuffer()));
    } catch (error) {
      if (response.destroyed) return;
      console.error(JSON.stringify({ event: "X1_COMPILED_API_REFUSAL", predicate: (error as Error).message }));
      response.writeHead(503, { "content-type": "application/json" }); response.end('{"error":"development_owner_unavailable"}');
    } finally { response.removeListener("close", disconnect); activeRequests--; }
  });
  const port = Number(process.env.PORT ?? "3100");
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error("X1_LOCAL_PORT_INVALID");
  await new Promise<void>((resolve, reject) => { api.once("error", reject); api.listen(port, "127.0.0.1", resolve); });
  console.log(JSON.stringify({ event: installed.manifest.schema === "finnor.postz.w2.development-installation.v1"
    ? "W2_COMPILED_API_READY" : "X1_COMPILED_API_READY", pid: process.pid, address: api.address(),
    manifestDigest: installed.manifestDigest, role: role.current_user, productionActive: false }));
  return api;
}
