import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { join } from "node:path";

type Pins = {issuer: string; authority: string; witness: string; tenantId: string; rightDigest: string};
type Role = "sender" | "scheduler" | "consumer";

export function startWorker(workId: string, role: Role, pins?: Pins) {
  const database = new URL(process.env.DATABASE_URL!);
  const origin = new URL(process.env.FINNOR_DISPOSABLE_ELIGIBILITY_PROVIDER_ORIGIN!);
  const directory = process.env.FINNOR_PE_OBJECTIVE_EVIDENCE_DIR;
  if (process.env.NODE_ENV !== "test" || database.username !== "finnor_worker" || !directory ||
      database.hostname !== "127.0.0.1" || origin.hostname !== "127.0.0.1" || process.env.AUTH_DEV_BYPASS !== "0")
    throw Error("Physical replay requires disposable loopback services and restricted worker credentials");
  const workerId = `standing:${workId}:${role}`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    ["PATH","HOME","TMPDIR","DATABASE_URL","FINNOR_DB_POOL_MAX","FINNOR_TEST_PORTFOLIO_KEYS",
      "FINNOR_DISPOSABLE_ELIGIBILITY_PROVIDER_ORIGIN","FINNOR_DISPOSABLE_SUPPLIER_ISSUER",
      "FINNOR_DISPOSABLE_SUPPLIER_ANSWER","FINNOR_DISPOSABLE_SUPPLIER_WITNESS"].includes(key)));
  if (pins) Object.assign(env, {FINNOR_DISPOSABLE_SUPPLIER_ISSUER:pins.issuer,
    FINNOR_DISPOSABLE_SUPPLIER_ANSWER:pins.authority,FINNOR_DISPOSABLE_SUPPLIER_WITNESS:pins.witness,
    FINNOR_DISPOSABLE_SUPPLIER_CLAIM:JSON.stringify({tenantId:pins.tenantId,workId,rightDigest:pins.rightDigest})});
  const launchedAt = new Date().toISOString();
  const child = spawn(process.execPath, ["--import=tsx", "apps/worker/src/index.ts"], {
    env: { ...env, NODE_ENV:"test", SECRETS_PROVIDER:"env", AUTH_DEV_BYPASS:"0", FINNOR_COMPILED_WORKER:"1", WORKER_CONCURRENCY:"1",
      FINNOR_WORKLOAD_CLASS:role === "scheduler" ? "BACKGROUND" : "INTERACTIVE", FINNOR_WORKER_INSTANCE_ID:workerId },
    detached:true, stdio:["ignore","pipe","inherit"],
  });
  const boot: {workerId:string; pid?:number; launchedAt:string; readyAt?:string} = {workerId,pid:child.pid,launchedAt};
  child.stdout.on("data",chunk=>{
    for (const line of String(chunk).split("\n")) if (line.includes("supplier_claim_checked")) console.log(line);
    if (!boot.readyAt && String(chunk).includes("worker_started")) boot.readyAt = new Date().toISOString();
  });
  // Stop the detached process group, including any children the job started.
  const kill = (signal: NodeJS.Signals) => {
    if (!child.pid || child.exitCode !== null || child.signalCode) return false;
    try { return process.kill(-child.pid,signal); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; return false; }
  };
  const exit = new Promise<NodeJS.Signals | null>(resolve=>{
    child.once("error",()=>resolve(null));
    child.once("close",(code,signal)=>{
      const exitedAt = new Date().toISOString();
      appendFileSync(join(directory,"worker-processes.ndjson"),JSON.stringify({...boot,code,signal,exitedAt,
        lifetimeMs:Date.parse(exitedAt)-Date.parse(launchedAt)})+"\n",{mode:0o600});
      resolve(signal);
    });
  });
  return {boot,child,kill,exit,async stop() {
    kill("SIGTERM");
    const timer = setTimeout(()=>kill("SIGKILL"),2000);
    try { await exit; } finally { clearTimeout(timer); }
  }};
}

const senders = new Map<string, ReturnType<typeof startWorker>>();

export function launchBoundSender(workId: string, pins: Pins) {
  if (senders.has(workId)) throw Error("Duplicate physical sender");
  const sender = startWorker(workId,"sender",pins);
  senders.set(workId,sender);
  return () => { senders.delete(workId); return sender.stop(); };
}

export function boundSender(workId: string) {
  const sender = senders.get(workId);
  if (!sender) throw Error("Expected sender at supplier binding");
  return sender;
}
