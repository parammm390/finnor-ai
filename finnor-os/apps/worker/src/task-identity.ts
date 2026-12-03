import { hostname } from "node:os";

export let WORKER_HEARTBEAT_ID = process.env.FINNOR_WORKER_INSTANCE_ID?.trim()
  || `worker:${hostname()}:${process.pid}`;

/** Bind all claim, lease and release evidence to the actual ECS task. Fargate
 * injects a task-local metadata endpoint; a production task that cannot prove
 * its identity must not contribute a possibly stale anonymous heartbeat. */
export async function initializeWorkerTaskIdentity(): Promise<void> {
  const metadataUri = process.env.ECS_CONTAINER_METADATA_URI_V4;
  if (!metadataUri) {
    if (process.env.FINNOR_ENVIRONMENT === "production" && process.env.NODE_ENV === "production") {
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
