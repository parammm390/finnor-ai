import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { parseWorkloadClass } from "../../../packages/db/compute-contract";

export let WORKER_HEARTBEAT_ID = process.env.FINNOR_WORKER_INSTANCE_ID?.trim()
  || `worker:${hostname()}:${process.pid}`;

const IMDS = "http://169.254.169.254/latest";
const ec2ProcessId = randomUUID();

async function readEc2WorkerIdentity(): Promise<string> {
  const workload = parseWorkloadClass(process.env.FINNOR_WORKLOAD_CLASS);
  const region = process.env.AWS_REGION?.trim();
  if (!region) throw new Error("EC2 workers require AWS_REGION");
  const tokenResponse = await fetch(`${IMDS}/api/token`, {
    method: "PUT",
    headers: { "X-aws-ec2-metadata-token-ttl-seconds": "60" },
    redirect: "error",
    signal: AbortSignal.timeout(5_000),
  });
  if (!tokenResponse.ok) throw new Error(`EC2 IMDSv2 token request returned HTTP ${tokenResponse.status}`);
  const token = (await tokenResponse.text()).trim();
  if (!token) throw new Error("EC2 IMDSv2 token request returned an empty token");
  const response = await fetch(`${IMDS}/dynamic/instance-identity/document`, {
    headers: { "X-aws-ec2-metadata-token": token },
    redirect: "error",
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error(`EC2 IMDSv2 identity request returned HTTP ${response.status}`);
  const identity = await response.json() as { instanceId?: unknown; accountId?: unknown; region?: unknown } | null;
  if (!identity || typeof identity.instanceId !== "string" || !/^i-(?:[0-9a-f]{8}|[0-9a-f]{17})$/.test(identity.instanceId)
    || typeof identity.accountId !== "string" || !/^\d{12}$/.test(identity.accountId) || identity.region !== region) {
    throw new Error("EC2 IMDSv2 returned an invalid instance identity or Region");
  }
  return `ec2:${identity.accountId}:${region}:${identity.instanceId}:${workload}:${ec2ProcessId}`;
}

export async function initializeWorkerTaskIdentity(): Promise<void> {
  const metadataUri = process.env.ECS_CONTAINER_METADATA_URI_V4;
  const runtime = process.env.FINNOR_WORKER_RUNTIME;
  if (runtime === "ec2") {
    if (metadataUri) throw new Error("EC2 worker runtime cannot use ECS task metadata");
    WORKER_HEARTBEAT_ID = await readEc2WorkerIdentity();
    process.env.FINNOR_WORKER_INSTANCE_ID = WORKER_HEARTBEAT_ID;
    return;
  }
  if (runtime !== undefined && runtime !== "ecs") {
    throw new Error("FINNOR_WORKER_RUNTIME must be ecs or ec2");
  }
  if (!metadataUri) {
    if (runtime === "ecs" || (process.env.FINNOR_ENVIRONMENT === "production" && process.env.NODE_ENV === "production")) {
      throw new Error("ECS task metadata endpoint is required in production");
    }
    return;
  }
  const response = await fetch(`${metadataUri}/task`, { signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error(`ECS task metadata returned HTTP ${response.status}`);
  const metadata = await response.json() as { TaskARN?: unknown };
  const taskArn = metadata.TaskARN;
  if (typeof taskArn !== "string" || !/^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task\/[A-Za-z0-9/_-]+$/.test(taskArn)) {
    throw new Error("ECS task metadata omitted a valid TaskARN");
  }
  const region = process.env.AWS_REGION;
  if (region && !taskArn.startsWith(`arn:aws:ecs:${region}:`)) throw new Error("ECS task metadata Region differs from configured Region");
  WORKER_HEARTBEAT_ID = `ecs:${taskArn}`;
  process.env.FINNOR_WORKER_INSTANCE_ID = WORKER_HEARTBEAT_ID;
}
