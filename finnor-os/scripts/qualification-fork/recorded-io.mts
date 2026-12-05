import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { durableJson, origin, seal } from "./checkpoint.mjs";

export interface WireRequest {
  method: string;
  target: string;
  headers: { host: string | null; authorization: string | null; contentType: string | null };
  body: string;
}
export function wire(method: string, port: number, target: string, body = "", authorization?: string): WireRequest {
  return {
    method, target, body,
    headers: {
      host: `127.0.0.1:${port}`, authorization: authorization ?? null,
      contentType: body || authorization ? "application/json" : null,
    },
  };
}

export function wireReceived(method: string, target: string, headers: Headers, body: string): WireRequest {
  for (const name of ["cookie", "x-tenant-id", "x-user-id", "x-user-role", "x-forwarded-for",
    "x-real-ip", "x-correlation-id", "idempotency-key", "content-encoding"]) {
    assert(!headers.has(name), `Unrecorded request header: ${name}`);
  }
  return {
    method, target, body,
    headers: {
      host: headers.get("host"), authorization: headers.get("authorization"),
      contentType: headers.get("content-type"),
    },
  };
}

export interface RecordedRequest {
  id: string;
  at: number;
  request: WireRequest;
}

export class InputTape<T extends RecordedRequest> {
  private cursor = 0;
  private violation: string | null = null;

  constructor(private readonly inputs: readonly T[]) {}

  take(request: WireRequest): T {
    assert(!this.violation, this.violation ?? "");
    const entry = this.inputs[this.cursor];
    if (!entry || entry.at !== Date.now() || seal(entry.request) !== seal(request)) {
      this.violation = `Missing exact recorded input at ${this.cursor}; expected ${entry?.id ?? "end of tape"}, received ${request.method} ${request.target}`;
      throw Error(this.violation);
    }
    this.cursor++;
    return entry;
  }

  finish() {
    assert(!this.violation, this.violation ?? "");
    assert.equal(this.cursor, this.inputs.length,
      `Recorded inputs were not consumed: ${this.inputs.slice(this.cursor).map(entry => entry.id).join(", ")}`);
    return this.cursor;
  }
}

/** Suppress ambient provider routes in the disposable Node hosts. SQL also uses
 * the runner-owned loopback DSN. Redirect handling belongs to the callers. */
export function restrictFetch(ports: number[]) {
  const permitted = new Set(ports.map(origin));
  const fetchNative = globalThis.fetch;
  globalThis.fetch = async (target, options) => {
    const url = new URL(target instanceof Request ? target.url : target);
    assert(permitted.has(url.origin) && !url.username && !url.password, "Unrecorded external fixture origin");
    return fetchNative(target, { ...options, redirect: "error" });
  };
}

export async function sendRecorded(port: number, recorded: RecordedRequest) {
  const { request } = recorded;
  assert.equal(Date.now(), recorded.at, `Wrong clock at ${recorded.id}`);
  assert.equal(request.headers.host, `127.0.0.1:${port}`);
  const headers = new Headers();
  if (request.headers.authorization) headers.set("authorization", request.headers.authorization);
  if (request.headers.contentType) headers.set("content-type", request.headers.contentType);
  const res = await fetch(origin(port) + request.target, {
    method: request.method, headers, ...(request.body ? { body: request.body } : {}),
    signal: AbortSignal.timeout(20_000),
  });
  return { status: res.status, body: await res.json() };
}

export interface ProviderInput extends RecordedRequest {
  behavior: "commit" | "readback" | "held";
}
interface ProviderEvent {
  id: string;
  state: "committed" | "readback" | "callback-pending" | "callback-delivered" | "callback-disconnected";
  request: string;
  at: number;
}
export interface ProviderState {
  schema: 1;
  records: Record<string, { request: string; receipt: Record<string, unknown>; committedAt: number }>;
  journal: ProviderEvent[];
}

export const emptyProvider: ProviderState = { schema: 1, records: {}, journal: [] };

export async function startProvider(port: number, path: string) {
  const state = JSON.parse(await readFile(path, "utf8")) as ProviderState;
  assert.equal(state.schema, 1);
  assert(!state.journal.some(row => row.state === "callback-pending" &&
    !state.journal.some(end => end.id === row.id &&
      (end.state === "callback-delivered" || end.state === "callback-disconnected"))), "Snapshot includes a live callback");
  let tape = new InputTape<ProviderInput>([]);
  let inFlight = 0;
  let failure: unknown;
  let notify: () => void;
  let arrived: Promise<void>;
  let pending: { entry: ProviderInput; release: (status: "deliver" | "disconnect") => void } | null = null;

  const notifyNext = () => { arrived = new Promise(resolve => { notify = resolve; }); };
  notifyNext();
  const record = async (entry: ProviderInput, transition: ProviderEvent["state"]) => {
    state.journal.push({ id: entry.id, state: transition, at: Date.now(), request: seal(entry.request) });
    await durableJson(path, state);
  };

  const server = createServer(async (req, res) => {
    inFlight++;
    try {
      assert.equal(inFlight, 1, "Unexpected concurrent fixture calls");
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        const bytes = Buffer.from(chunk);
        size += bytes.length;
        assert(size <= 4096, "Provider input is oversized");
        chunks.push(bytes);
      }
      const body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks, size));
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers))
        if (typeof value === "string") headers.set(name, value);
      const entry = tape.take(wireReceived(req.method!, req.url!, headers, body));
      res.setHeader("content-type", "application/json");
      if (entry.behavior === "commit") {
        const input = JSON.parse(body);
        assert(!Object.hasOwn(state.records, input.effectId), "Provider effect was already committed");
        state.records[input.effectId] = {
          request: seal(entry.request), committedAt: Date.now(), receipt: { ...input, status: "received" },
        };
        await record(entry, "committed");
        res.end(JSON.stringify({ acknowledged: true }));
      } else {
        const effect = state.records[req.url!.slice("/operations/".length)];
        assert(effect, "Independent readback lost a committed provider effect");
        if (entry.behavior === "held") {
          let disconnected = false;
          const response = new Promise<"deliver" | "disconnect">(resolve => {
            pending = { entry, release: resolve };
            res.once("close", () => { disconnected = true; resolve("disconnect"); });
          });
          await record(entry, "callback-pending");
          notify();
          const outcome = await response;
          pending = null;
          await record(entry, outcome === "deliver" && !disconnected ? "callback-delivered" : "callback-disconnected");
          if (outcome === "disconnect" || disconnected) return;
        } else {
          await record(entry, "readback");
        }
        res.end(JSON.stringify(effect.receipt));
      }
    } catch (error) {
      failure ??= error;
      res.writeHead(409);
      res.end("{}");
      notify();
    } finally {
      inFlight--;
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });

  function healthy() {
    if (failure) throw failure;
  }

  return {
    state,
    arm(inputs: readonly ProviderInput[]) {
      healthy();
      assert.equal(inFlight, 0);
      tape.finish();
      tape = new InputTape(inputs);
    },
    async waitForCallback() {
      let timeout: NodeJS.Timeout | undefined;
      try {
        await Promise.race([arrived!, new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(Error("Recorded provider callback never arrived")), 12_000);
        })]);
      } finally { clearTimeout(timeout); }
      healthy();
      assert(pending, "Expected a pending provider callback");
      notifyNext();
      return pending.entry.id;
    },
    deliverCallback(id: string) {
      assert.equal(pending?.entry.id, id, "Missing exact recorded callback");
      pending!.release("deliver");
    },
    async waitForDisconnect(id: string) {
      const until = performance.now() + 5000;
      while (inFlight && performance.now() < until) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      healthy();
      assert.equal(inFlight, 0);
      const last = state.journal.at(-1);
      assert(last?.id === id && last.state === "callback-disconnected");
    },
    async quiesce() {
      healthy();
      // The consumer can exit while our disconnect journal entry is still fsyncing.
      const until = performance.now() + 5000;
      while (inFlight && performance.now() < until) {
        assert(!pending, "A callback spans the cut");
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(inFlight, 0);
      tape.finish();
      assert.deepEqual(JSON.parse(await readFile(path, "utf8")), state, "Provider state was not durable");
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
