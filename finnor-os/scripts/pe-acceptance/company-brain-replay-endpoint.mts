import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { createInterface } from "node:readline";
import { closePool, getPool } from "@finnor/db";

assert(process.env.NODE_ENV === "test");
const key = JSON.parse(process.env.FINNOR_BRAIN_ORACLE_KEY ?? "null");
assert(key);
const jwksUrl = `${process.env.SUPABASE_URL}/auth/v1/.well-known/jwks.json`;
let jwksCalls = 0;
globalThis.fetch = async resource => {
  assert.equal(new URL(resource instanceof Request ? resource.url : resource).href, jwksUrl);
  jwksCalls++;
  return Response.json({ keys: [key] });
};
const { POST } = await import("../../apps/api/app/api/company-brain/[operation]/route");
assert.equal(getPool().options.max, 1);
let maintenance: unknown[] = [];
const revisionTrace = channel("centropy.company-brain.revision");
const recordRevision = (update: unknown) => maintenance.push(update);
revisionTrace.subscribe(recordRevision);
const input = createInterface({ input: process.stdin });
try {
  for await (const line of input) {
    const request = JSON.parse(line) as {
      operation: string; body: string; token: string; mode: "full" | "maintained"; tenantLimit: string; ipLimit: string;
    };
    process.env.FINNOR_COMPANY_BRAIN_REVISION_STORE = request.mode === "full" ? "off" : "on";
    process.env.RATE_LIMIT_PER_MINUTE = request.tenantLimit;
    process.env.RATE_LIMIT_IP_PER_MINUTE = request.ipLimit;
    const message = new Request(`http://localhost/api/company-brain/${request.operation}`, {
      method: "POST", headers: { authorization: `Bearer ${request.token}`, "content-type": "application/json" }, body: request.body,
    });
    maintenance = [];
    const start = performance.now();
    const startCpu = process.cpuUsage();
    const response = await POST(message, { params: Promise.resolve({ operation: request.operation }) });
    const appCpu = process.cpuUsage(startCpu);
    const raw = await response.text();
    process.stdout.write(JSON.stringify({
      status: response.status, raw, appCpuMs: (appCpu.user + appCpu.system) / 1000,
      readMs: performance.now() - start, completedAtMs: Date.now(), maintenance, jwksCalls,
    }) + "\n");
  }
} finally {
  revisionTrace.unsubscribe(recordRevision);
  await closePool();
}
process.exit(0);
