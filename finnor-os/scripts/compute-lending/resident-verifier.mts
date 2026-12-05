import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
import { verifyAllocationCertificate, verifyCanonicalAllocation } from "../../packages/epistemic-runtime/src/allocation-checker";
import { AllocationContractError } from "../../packages/epistemic-runtime/src/allocation-contracts";
import { epistemicHash } from "../../packages/epistemic-runtime/src/source-precedence";
import type { AllocationCertificate, CanonicalAllocationProblem } from "@finnor/shared-types";

type VerifyInput = { problem: CanonicalAllocationProblem; certificate: AllocationCertificate; deadlineMs: number };
type Unit = { workload: "verify"; input: string } |
  { workload: "solve"; input: string; problem: CanonicalAllocationProblem; policyColumns: string[] };
type Request = { ticket: string; index: number; deadline: number; vector?: number[]; notBeforeNs?: string };

const [path, relayToken] = process.argv.slice(2);
const units = (JSON.parse(readFileSync(path!, "utf8")) as { units: Unit[] }).units;
const input = units.map(unit => unit.workload === "verify" ? JSON.parse(unit.input) as VerifyInput : null);
const reply = (body: object) => process.stdout.write(JSON.stringify(body) + "\n");
const parking = new Int32Array(new SharedArrayBuffer(4));
const timestamp = () => process.hrtime.bigint().toString();
function handle(line: string) {
  if (Buffer.byteLength(line) > 2 * 1024 * 1024) throw new Error("Resident verifier input exceeds its bound");
  const request = JSON.parse(line) as Request;
  const unit = units[request.index];
  if (!unit || !Number.isSafeInteger(request.deadline) || typeof request.ticket !== "string")
    throw new Error("Invalid exact preparation command");
  if (request.notBeforeNs) {
    const release = BigInt(request.notBeforeNs);
    for (let remaining = release - process.hrtime.bigint(); remaining > 0n; remaining = release - process.hrtime.bigint())
      Atomics.wait(parking, 0, 0, Number(remaining) / 1e6);
  }
  const time = request.deadline - Date.now();
  if (time <= 0) {
    reply({ kind: "expired", ticket: request.ticket });
    return;
  }
  const cpuAt = process.cpuUsage();
  reply({ kind: "start", ticket: request.ticket, at: timestamp() });
  let result: object;
  try {
    if (unit.workload === "solve") {
      const vector = request.vector;
      if (!vector || vector.length <= unit.policyColumns.length || !vector.every(Number.isFinite))
        throw new Error("Native solver output has changed shape");
      const selected = unit.policyColumns.filter((_, i) => vector[i]! > 0.5);
      const check = verifyCanonicalAllocation(unit.problem, selected);
      if (!check.feasible) throw new Error("Native candidate failed the original exact constraints");
      result = { selected: check.selectedPolicyIds, objective: check.objective, checkDigest: epistemicHash(check) };
    } else {
      const original = input[request.index]!;
      verifyAllocationCertificate(original.problem, original.certificate, Math.min(time, original.deadlineMs));
      result = { verdict: "VERIFIED", certificate: original.certificate.ref.contentDigest };
    }
  } catch (error) {
    if (!(error instanceof AllocationContractError) || error.code !== "INVALID_CANDIDATE" || unit.workload !== "verify") {
      reply({ kind: "error", ticket: request.ticket, at: timestamp(), error: String(error) });
      return;
    }
    result = { verdict: error.code };
  }
  reply({ kind: "result", ticket: request.ticket, at: timestamp(),
    cpu: process.cpuUsage(cpuAt), rss: process.memoryUsage().rss, result });
}

const relay = relayToken ? createServer(connection => {
  connection.on("error", () => connection.destroy());
  const lines = createInterface({ input: connection });
  lines.on("line", line => {
    const prefix = relayToken + " ";
    if (line.startsWith(prefix)) handle(line.slice(prefix.length));
    else connection.destroy();
  });
}) : undefined;
if (relay) {
  await new Promise<void>((ok, fail) => {
    relay.once("error", fail);
    relay.listen(0, "127.0.0.1", ok);
  });
}
const address = relay?.address();
reply({ kind: "ready", pid: process.pid, at: timestamp(), rss: process.memoryUsage().rss, cumulativeCpu: process.cpuUsage(),
  relayPort: address && typeof address === "object" ? address.port : undefined });
const commands = createInterface({ input: process.stdin });
commands.on("line", handle);
commands.once("close", () => {
  relay?.close();
  reply({ kind: "totals", pid: process.pid, at: timestamp(), cumulativeCpu: process.cpuUsage(), rss: process.memoryUsage().rss });
});
