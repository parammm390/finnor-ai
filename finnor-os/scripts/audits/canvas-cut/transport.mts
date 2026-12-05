import { createServer, type Server, type IncomingMessage } from "node:http";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";

export async function listen(server: Server) {
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Loopback address unavailable");
  return {
    origin: "http://127.0.0.1:" + address.port,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

async function bodyOf(request: IncomingMessage, limit = 1_048_576) {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (Buffer.byteLength(body) > limit) throw Error("Fixture request exceeds the local limit");
  }
  return body;
}

export async function startIdentity() {
  const secret = randomBytes(32);
  const password = randomBytes(18).toString("base64url");
  const identities = new Map<string, { id: string; email: string; aud: string; role: string; app_metadata: object; user_metadata: object }>();
  const mac = (input: string) => createHmac("sha256", secret).update(input).digest();
  const encode = (input: unknown) => Buffer.from(JSON.stringify(input)).toString("base64url");
  const issue = (email: string) => {
    const user = identities.get(email);
    if (!user) throw Error("Unknown disposable identity");
    const payload = encode({ alg: "HS256", typ: "JWT" }) + "." + encode({
      sub: user.id, email, aud: "authenticated", exp: Math.floor(Date.now() / 1_000) + 3600, iss: identity.origin + "/auth/v1",
    });
    return payload + "." + mac(payload).toString("base64url");
  };
  const identity = await listen(createServer(async (request, response) => {
    response.setHeader("access-control-allow-origin", request.headers.origin ?? "*");
    response.setHeader("access-control-allow-headers", "authorization,apikey,content-type,x-client-info,x-supabase-api-version");
    response.setHeader("access-control-allow-methods", "GET,POST,OPTIONS");
    response.setHeader("content-type", "application/json");
    try {
      if (request.method === "OPTIONS") { response.end(); return; }
      if (request.url?.startsWith("/auth/v1/token")) {
        const input = JSON.parse(await bodyOf(request, 16_384));
        if (input.password !== password || !identities.has(input.email)) throw Error("Invalid credentials");
        response.end(JSON.stringify({ user: identities.get(input.email), access_token: issue(input.email),
          token_type: "bearer", expires_in: 3600, refresh_token: randomBytes(18).toString("base64url") }));
        return;
      }
      const [header, payload, signature] = String(request.headers.authorization).replace(/^Bearer /, "").split(".");
      const actual = Buffer.from(signature ?? "", "base64url");
      const expected = mac(header + "." + payload);
      if (!payload || actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw Error("Invalid token");
      const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
      const user = identities.get(claims.email);
      if (!user || claims.sub !== user.id || claims.exp <= Math.floor(Date.now() / 1_000)) throw Error("Expired identity");
      if (request.url !== "/auth/v1/user") { response.writeHead(404); response.end("{}"); return; }
      response.end(JSON.stringify(user));
    } catch { response.writeHead(401); response.end('{"message":"Disposable identity refused"}'); }
  }));
  return { ...identity, issue, password, add: (email: string, id: string) =>
    identities.set(email, { id, email, aud: "authenticated", role: "authenticated", app_metadata: { provider: "email" }, user_metadata: {} }) };
}

export async function startApi(directory: string, traffic: object[]) {
  const routes = (await readdir(directory, { recursive: true })).filter(path => path.endsWith("/route.ts"))
    .map(path => ({ file: join(directory, path), parts: relative(directory, join(directory, path, "..")).split("/") }))
    .sort((a, b) => a.parts.filter(part => part.startsWith("[")).length - b.parts.filter(part => part.startsWith("[")).length);
  return listen(createServer(async (request, response) => {
    const start = performance.now();
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const parts = url.pathname.replace(/^\/api\//, "").split("/").map(decodeURIComponent);
    const method = request.method ?? "GET";
    try {
      for (const route of routes) {
        if (route.parts.length !== parts.length || route.parts.some((part, i) => !part.startsWith("[") && part !== parts[i])) continue;
        const params = Object.fromEntries(route.parts.flatMap((part, i) => part.startsWith("[") ? [[part.slice(1, -1), parts[i]]] : []));
        const handler = (await import(pathToFileURL(route.file).href))[method];
        if (!handler) continue;
        const headers = new Headers();
        for (const [name, value] of Object.entries(request.headers)) if (typeof value === "string") headers.set(name, value);
        const input = new Request(url, { method, headers, ...(!["GET", "HEAD"].includes(method) ? { body: await bodyOf(request) } : {}) });
        const output: Response = await handler(input, { params: Promise.resolve(params) });
        const resultHeaders: Record<string, string> = {};
        output.headers.forEach((value, name) => { resultHeaders[name] = value; });
        response.writeHead(output.status, resultHeaders);
        response.end(Buffer.from(await output.arrayBuffer()));
        return;
      }
      response.writeHead(404); response.end("{}");
    } catch (error) {
      console.error("Route fixture error", url.pathname, error);
      response.writeHead(500); response.end("{}");
    } finally {
      traffic.push({ path: url.pathname, method, status: response.statusCode, ms: performance.now() - start, signed: Boolean(request.headers.authorization) });
    }
  }));
}
