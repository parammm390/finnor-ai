import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initializeWorkerTaskIdentity, WORKER_HEARTBEAT_ID } from "../../apps/worker/src/heartbeat";

const document = { instanceId: "i-0123456789abcdef0", accountId: "147192460071", region: "us-east-1" };
const stubIdentity = (identity: unknown = document) => vi.fn()
  .mockResolvedValueOnce(new Response("token"))
  .mockResolvedValueOnce(Response.json(identity));

beforeEach(() => {
  vi.stubEnv("FINNOR_ENVIRONMENT", "production");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("AWS_REGION", "us-east-1");
  vi.stubEnv("ECS_CONTAINER_METADATA_URI_V4", undefined);
  vi.stubEnv("FINNOR_WORKER_RUNTIME", "ec2");
  vi.stubEnv("FINNOR_WORKLOAD_CLASS", "REALTIME");
  vi.stubEnv("FINNOR_WORKER_INSTANCE_ID", "unverified");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("production worker runtime identity", () => {
  it("uses IMDSv2 and binds the host, class and process to the worker identity", async () => {
    const fetch = stubIdentity();
    vi.stubGlobal("fetch", fetch);
    await initializeWorkerTaskIdentity();
    expect(fetch).toHaveBeenNthCalledWith(1, "http://169.254.169.254/latest/api/token", expect.objectContaining({
      method: "PUT", headers: { "X-aws-ec2-metadata-token-ttl-seconds": "60" }, redirect: "error",
    }));
    expect(fetch).toHaveBeenNthCalledWith(2, "http://169.254.169.254/latest/dynamic/instance-identity/document", expect.objectContaining({
      headers: { "X-aws-ec2-metadata-token": "token" }, redirect: "error",
    }));
    expect(WORKER_HEARTBEAT_ID).toMatch(/^ec2:147192460071:us-east-1:i-0123456789abcdef0:REALTIME:[0-9a-f-]{36}$/);
    const processNonce = WORKER_HEARTBEAT_ID.split(":").at(-1);
    vi.stubEnv("FINNOR_WORKLOAD_CLASS", "HEAVY");
    vi.stubGlobal("fetch", stubIdentity());
    await initializeWorkerTaskIdentity();
    expect(process.env.FINNOR_WORKER_INSTANCE_ID).toBe(`ec2:147192460071:us-east-1:i-0123456789abcdef0:HEAVY:${processNonce}`);
  });

  it("rejects IMDS failure and a mismatched identity instead of adopting an env-supplied ID", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 401 }));
    vi.stubGlobal("fetch", fetch);
    await expect(initializeWorkerTaskIdentity()).rejects.toThrow("EC2 IMDSv2 token request returned HTTP 401");
    expect(fetch).toHaveBeenCalledTimes(1);
    vi.stubGlobal("fetch", stubIdentity({ ...document, region: "us-east-2" }));
    await expect(initializeWorkerTaskIdentity()).rejects.toThrow("invalid instance identity or Region");
    expect(process.env.FINNOR_WORKER_INSTANCE_ID).toBe("unverified");
  });

  it("does not fall back to EC2 without explicit opt-in and preserves ECS task validation", async () => {
    vi.stubEnv("FINNOR_WORKER_RUNTIME", "other");
    await expect(initializeWorkerTaskIdentity()).rejects.toThrow("FINNOR_WORKER_RUNTIME must be ecs or ec2");
    vi.stubEnv("FINNOR_WORKER_RUNTIME", undefined);
    await expect(initializeWorkerTaskIdentity()).rejects.toThrow("ECS task metadata endpoint is required in production");
    vi.stubEnv("ECS_CONTAINER_METADATA_URI_V4", "http://169.254.170.2/v4/task");
    const task = "arn:aws:ecs:us-east-1:147192460071:task/finnor/012345";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ TaskARN: task })));
    await initializeWorkerTaskIdentity();
    expect(process.env.FINNOR_WORKER_INSTANCE_ID).toBe(`ecs:${task}`);
    vi.stubEnv("FINNOR_WORKER_RUNTIME", "ec2");
    await expect(initializeWorkerTaskIdentity()).rejects.toThrow("EC2 worker runtime cannot use ECS task metadata");
  });
});
