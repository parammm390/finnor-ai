import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { InputTape, restrictFetch, wireReceived, type RecordedRequest, type WireRequest } from "./recorded-io.mjs";

export interface Transport {
  tenant: string;
  owner: string;
  peer: string;
  key: string;
  sessions: Record<string, string>;
  users: Array<{ id: string; email: string }>;
  issuedAt: number;
  apiPort: number;
  authPort: number;
  providerPort: number;
}

export class RuntimeExited extends Error {}

export async function startRuntime(kind: "app" | "worker", env: NodeJS.ProcessEnv, transport: Transport) {
  const compiled = env.FINNOR_QUALIFICATION_IMAGE;
  const entry = compiled
    ? [resolve(compiled, "child.mjs")]
    : ["--import=tsx", fileURLToPath(new URL("./runtime-child.mts", import.meta.url))];
  const processChild = spawn(process.execPath, [...entry, kind], {
    env, stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    processChild.once("error", reject);
    processChild.once("exit", (code, signal) => resolve({ code, signal }));
  });
  const ready = new Promise<void>(resolve => processChild.once("message", () => resolve()));
  let serial = 0;
  const call = <T,>(command: string, data?: unknown) => {
    const id = ++serial;
    return new Promise<T>((resolve, reject) => {
      const clean = () => {
        clearTimeout(timer);
        processChild.off("message", receive);
        processChild.off("exit", onExit);
      };
      const receive = (message: { id: number; error?: string; result?: T }) => {
        if (message.id !== id) return;
        clean();
        if (message.error) reject(Error(message.error));
        else resolve(message.result as T);
      };
      const onExit = (code: number, signal: NodeJS.Signals) => {
        clean();
        reject(new RuntimeExited(`${kind} exited during ${command} (${code ?? signal})`));
      };
      const timer = setTimeout(() => {
        clean();
        reject(Error(`${kind} timed out during ${command}`));
      }, 30000);
      processChild.on("message", receive);
      processChild.on("exit", onExit);
      processChild.send({ id, command, data }, error => {
        if (error) { clean(); reject(error); }
      });
    });
  };
  try {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        ready,
        exit.then(result => { throw Error(`${kind} failed to start: ${JSON.stringify(result)}`); }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Error(`${kind} timed out before starting`)), 30000);
        }),
      ]);
    } finally { clearTimeout(timer); }
    const authorization = await call<{ actor: string; other: string } | undefined>("boot", transport);
    return {
      authorization, call,
      async close() {
        if (processChild.exitCode !== null || processChild.signalCode !== null) return;
        try { await call("close"); }
        finally { if (processChild.connected) processChild.disconnect(); }
        assert.deepEqual(await exit, { code: 0, signal: null }, `${kind} did not drain`);
      },
      async kill() {
        assert(processChild.kill("SIGKILL"), `${kind} was not interrupted`);
        assert.deepEqual(await exit, { code: null, signal: "SIGKILL" });
      },
    };
  } catch (error) {
    processChild.kill("SIGKILL");
    await exit.catch(() => undefined);
    throw error;
  }
}

// These are the same files selected by the HTTP fixture's route matcher.
// Literal imports bind their original handlers into the executable image.
const compiledRoutes: Record<string, () => Promise<Record<string, unknown>>> = {
  "objectives/route.ts": () => import("../../apps/api/app/api/objectives/route"),
  "actions/[id]/confirm/route.ts": () => import("../../apps/api/app/api/actions/[id]/confirm/route"),
  "works/[id]/replay/route.ts": () => import("../../apps/api/app/api/works/[id]/replay/route"),
};

export async function serveRuntime(kind: string) {
  assert(kind === "app" || kind === "worker");
  assert(process.send && process.env.FINNOR_ENVIRONMENT === "ordinary_disposable");
  const role = kind === "app" ? "finnor_app" : "finnor_worker";
  const { closePool, getPool } = await import("@finnor/db");
  async function verifyRole() {
    const { rows: [identity] } = await getPool().query(
      "SELECT current_user,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user");
    assert.deepEqual(identity, { current_user: role, rolsuper: false, rolbypassrls: false });
  }
  await verifyRole();
  let transport: Transport | undefined;
  let http: Awaited<ReturnType<typeof import("../v2/browser-http-fixture.mjs").browserHttpFixture>> | undefined;
  let worker: ReturnType<typeof import("../../apps/worker/src/index").createWorker> | undefined;
  let heartbeat: { markDraining(): Promise<void> } | undefined;
  const heartbeatStop = new AbortController();
  let tape: InputTape<RecordedRequest> | undefined;
  let recorded: WireRequest[] = [];
  let suspended = false;

  const workerOnly = () => {
    assert(worker && transport, "No ordinary worker is running");
    return worker;
  };
  async function dispatch(command: string, data: unknown) {
    assert(!suspended || command === "resume" || command === "close", "Runtime suspended at the cut");
    switch (command) {
      case "boot": {
        assert(!transport);
        transport = data as Transport;
        restrictFetch([transport.apiPort, transport.authPort, transport.providerPort]);
        if (kind === "app") {
          const { browserHttpFixture } = await import("../v2/browser-http-fixture.mjs");
          http = await browserHttpFixture(undefined, transport.tenant, transport.owner, transport.peer, {
            apiPort: transport.apiPort, authPort: transport.authPort,
            secret: Buffer.from(transport.key, "hex"), issuedAt: transport.issuedAt,
            sessions: transport.sessions, users: transport.users,
            loadRoute: process.env.FINNOR_QUALIFICATION_IMAGE ? async path => {
              const load = compiledRoutes[path];
              assert(load, `No compiled handler for ${path}`);
              return load();
            } : undefined,
            admit(request) {
              assert(!suspended, "Request reached the cut during suspension");
              const received = wireReceived(request.method, request.target, request.headers, request.body);
              if (tape) tape.take(received);
              else recorded.push(received);
            },
          });
          return http.recordedAuthorization;
        }
        const { createWorker } = await import("../../apps/worker/src/index");
        worker = createWorker();
        return;
      }
      case "arm":
        assert(http);
        tape?.finish();
        tape = new InputTape(data as RecordedRequest[]);
        return;
      case "finish":
        assert(http && tape);
        return tape.finish();
      case "recorded": {
        assert(http && !tape);
        const saved = recorded;
        recorded = [];
        return saved;
      }
      case "registration": {
        workerOnly();
        const wait = data as { workId: string; documentId: string };
        const { registerProvider } = await import("../../packages/orchestration/src/llm");
        const { DOCUMENT_SOURCE_REVISION_EVENT } = await import("@finnor/db");
        registerProvider("qualification-source-wait", () => ({
          name: "qualification-source-wait", contextWindowTokens: 131072,
          async complete(options) {
            const { goal } = JSON.parse(options.user);
            assert.equal(goal.workId, wait.workId, "Unregistered planner input");
            assert.equal(goal.criteria.length, 2, "Unregistered planner criteria");
            return JSON.stringify({ candidates: [{ version: 1, candidateKey: "inspect-operating-terms-on-change", nodes: [
              { key: "await_document_revision", kind: "wait", waitFor: {
                eventType: DOCUMENT_SOURCE_REVISION_EVENT, resource: { type: "document", id: wait.documentId },
                applicationRef: "current:default",
              }, supports: goal.criteria.map((criterion: { id: string }) => criterion.id) },
              ...goal.criteria.map((criterion: { id: string }, index: number) => ({
                key: `check_${index}`, kind: "check", criterionId: criterion.id, dependsOn: ["await_document_revision"],
              })),
            ] }] });
          },
        }));
        return;
      }
      case "heartbeat": {
        workerOnly();
        const { startHeartbeat } = await import("../../apps/worker/src/heartbeat");
        heartbeat = startHeartbeat(1000, heartbeatStop.signal);
        return;
      }
      case "tick": return workerOnly().tick();
      case "recover": return workerOnly().recoverExpiredRunningJobs();
      case "suspend":
        assert(transport && !heartbeat, "Only an idle replay runtime can cross the cut");
        tape?.finish();
        suspended = true;
        await closePool();
        return;
      case "resume":
        assert(suspended);
        await verifyRole();
        suspended = false;
        return;
      case "close":
        try { tape?.finish(); }
        finally {
          heartbeatStop.abort();
          try {
            await heartbeat?.markDraining();
            await http?.close();
          } finally { await closePool(); }
        }
        return;
      default: throw Error(`Unknown fixture control ${command}`);
    }
  }
  let activeCommands = 0;
  process.on("message", async ({ id, command, data }: { id: number; command: string; data?: unknown }) => {
    try {
      if (command === "suspend") assert.equal(activeCommands, 0, "A command is still running at the cut");
      activeCommands++;
      let result: unknown;
      try { result = await dispatch(command, data); }
      finally { activeCommands--; }
      process.send!({ id, result });
    } catch (error) {
      process.send!({ id, error: error instanceof Error ? error.stack : String(error) });
    }
  });
  process.send({ ready: true });
}
