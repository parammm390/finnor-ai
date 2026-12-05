import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { ResidentEngine, ns, type Request, type Ticket, type Trace } from "./engine.mjs";
import { gate } from "./seat-custody.mjs";

export type EngineConfig = { fixture: string; script: string; scriptSha: string; python: string; verifier: string };
export type Unit = { workload: "verify" | "solve"; input: string; expected: unknown };

export async function launchSlot(config: EngineConfig, cpu: number, directory: string, trace: Trace,
  live?: Set<ResidentEngine>, waitForNative = true) {
  const lock = gate(directory);
  const token = randomUUID();
  let verify: ResidentEngine | undefined, solve: ResidentEngine | undefined;
  try {
    const verifier = verify = new ResidentEngine("verifier", cpu, [process.execPath, "--max-old-space-size=256",
      "--v8-pool-size=1", config.verifier, config.fixture, token], trace, lock.file);
    live?.add(verifier);
    await verifier.ready;
    const solver = solve = new ResidentEngine("solver", cpu, ["/usr/bin/chrt", "--idle", "0", config.python,
      "-I", resolve("scripts/compute-lending/resident-solver.py"), config.fixture, config.script, config.scriptSha,
      String(verifier.relayPort), token], trace, lock.file);
    live?.add(solver);
    if (waitForNative) await solver.ready;
    return { verifier, solver, witness: lock.witness };
  } catch (error) {
    for (const engine of [verify, solve]) engine?.process.kill("SIGKILL");
    throw error;
  } finally {
    lock.close();
  }
}

export type Slot = Awaited<ReturnType<typeof launchSlot>>;

/** Wait for kernel-observed child exit before a caller may return the seat. */
export async function stopSlot(lane: Slot, trace: Trace, terminateVerifier = true) {
  trace({ kind: "stop_signal", at: ns().toString(), cpu: lane.solver.cpu,
    pids: [lane.verifier.process.pid, lane.solver.process.pid] });
  lane.solver.process.kill("SIGKILL");
  if (terminateVerifier) lane.verifier.process.kill("SIGKILL");
  const [solver, verifier] = await Promise.all([lane.solver.closed, terminateVerifier ? lane.verifier.closed : lane.verifier.end()]);
  trace({ kind: "slot_processes_closed", at: ns().toString(), cpu: lane.solver.cpu, solver, verifier });
}

export async function executeUnit(lane: Slot, unit: Unit, request: Request, ticket: Ticket) {
  if (unit.workload === "verify") return (await lane.verifier.run(request, ticket)).result;
  if (!lane.solver.isReady) await lane.solver.ready;
  const checked = lane.verifier.expect(ticket);
  const solved = lane.solver.run({ ...request, checkerTicket: checked.id }, ticket);
  try {
    const [, validation] = await Promise.all([solved, checked.promise]);
    return validation.result;
  } catch (error) {
    lane.verifier.abandon(checked.id, error instanceof Error ? error : new Error(String(error)));
    await solved.catch(() => undefined);
    throw error;
  }
}
