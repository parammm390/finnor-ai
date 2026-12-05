/** A new runtime process for each replacement: no reused pool, auth session,
 * imported application state or queue from the original stack. */
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { strict as assert } from "node:assert";
import { createServer, request as httpRequest } from "node:http";
import { ensureSecretsLoaded, secretProviderStatus } from "@finnor/security";
import { closePool } from "@finnor/db";
import { startRecoveryEmployeeStack } from "./employee-verification.mjs";
import { startRecoveredWorkers } from "./worker-verification.mjs";
import { restoreProtectedReceipts } from "./protected-receipts.mjs";

const input = JSON.parse(await readFile(process.argv[2]!, "utf8"));
const began = performance.now();
let stack: Awaited<ReturnType<typeof startRecoveryEmployeeStack>> | undefined;
let workerStack: Awaited<ReturnType<typeof startRecoveredWorkers>> | undefined;
async function command(expected: string): Promise<any> {
  return new Promise((yes, no) => {
    const clear = () => { clearTimeout(timer); process.off("message", receive); process.off("disconnect", disconnected); };
    const receive = (message: any) => { clear(); message?.type === expected ? yes(message) : no(Error("Recovery admission refused or invalid: " + message?.type)); };
    const disconnected = () => { clear(); no(Error("Recovery admission controller disconnected")); };
    const timer = setTimeout(() => { clear(); no(Error("Recovery admission controller timed out")); }, 30000);
    process.once("message", receive); process.once("disconnect", disconnected);
  });
}
async function holdLiveStack(result: any, frontendOrigin: string) {
  assert(process.send && process.connected, "A live recovery controller must own admission");
  let admitted = false;
  const ingress = createServer((incoming, outgoing) => {
    if (!admitted) { outgoing.writeHead(503, { "content-type": "application/json" }); outgoing.end('{"error":"recovery_verification_pending"}'); return; }
    const target = new URL(incoming.url ?? "/", frontendOrigin);
    if (target.origin !== frontendOrigin) { outgoing.writeHead(400); outgoing.end(); return; }
    const request = httpRequest(target, { method: incoming.method, headers: { ...incoming.headers, host: target.host } }, response => {
      outgoing.writeHead(response.statusCode ?? 502, response.headers); response.pipe(outgoing);
    });
    request.on("error", () => { if (!outgoing.headersSent) outgoing.writeHead(502); outgoing.end(); }); incoming.pipe(request);
  });
  await new Promise<void>((yes, no) => { ingress.once("error", no); ingress.listen(0, "127.0.0.1", yes); });
  const address = ingress.address(); assert(address && typeof address !== "string");
  try {
    await workerStack!.assertLive();
    const admission = command("ADMIT");
    process.send({ type: "VERIFIED", result, live: { frontendOrigin, trafficOrigin: "http://127.0.0.1:" + address.port } });
    await admission; await workerStack!.assertLive(); admitted = true;
    const cleanup = command("CLEANUP"); process.send({ type: "INGRESS_OPENED" });
    const completed = await cleanup;
    const workersAfterProbe = await workerStack!.assertLive();
    result.trafficVerification = { ...completed.trafficVerification, fourWorkerProcessesAliveAfterTrafficProbe: true, workerLiveness: workersAfterProbe };
  } finally {
    admitted = false; ingress.closeAllConnections(); await new Promise<void>(yes => ingress.close(() => yes()));
  }
}
try {
  await ensureSecretsLoaded();
  const secrets = secretProviderStatus();
  if (!secrets.loaded || secrets.provider !== "aws-secrets-manager") throw Error("Recovery did not exercise the normal managed secret path");
  const receiptStart = performance.now();
  const receipts = await restoreProtectedReceipts(input.receiptRestore, input.receiptDirectory, input.receiptManifest);
  const receiptRestoreMs = performance.now() - receiptStart;
  workerStack = await startRecoveredWorkers(input.workerUrl, input.adminUrl, input.jobs, input.employee);
  const workers = workerStack.result;
  stack = await startRecoveryEmployeeStack({ databaseUrl: input.appUrl, fixture: input.employee, identityProviderOrigin: input.identityProviderOrigin });
  const employee = await stack.verifySignedRoutes({ originalSessionToken: input.originalSessionToken });
  const result: any = { status: "PASS", nodeEnvironment: process.env.NODE_ENV, workers, employee, receipts, receiptRestoreMs, secrets };
  if (input.browser) {
    result.browser = await stack.verifyBrowser({ repoRoot: resolve(import.meta.dirname, "../../.."), outputDirectory: input.outputDirectory,
      frontendMode: "start", chromiumExecutable: process.env.RECOVERY_CHROMIUM_EXECUTABLE, timeoutMs: 240000,
      onVerified: async (browser, live) => { result.browser = browser; result.verifiedElapsedMs = performance.now() - began; await holdLiveStack(result, live.frontendOrigin); } });
  } else {
    result.browser = { status: "NOT_RUN", reason: "Explicit --routes-only qualification; full endpoint unproven" };
    result.verifiedElapsedMs = performance.now() - began; await holdLiveStack(result, stack.apiOrigin);
  }
  await workerStack.close();
  result.elapsedBeforeApiTeardownMs = performance.now() - began;
  await writeFile(input.resultFile, JSON.stringify(result, null, 2) + "\n", { mode: 0o600 });
} finally { await workerStack?.close(); await stack?.close(); await closePool(); if (process.connected) process.disconnect?.(); }
