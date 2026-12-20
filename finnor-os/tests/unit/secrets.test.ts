// Secrets manager — unconfigured/default state must be explicit, the prod safety
// guard must actually trip, and the AWS-backed path must actually fetch, cache, and
// retry — same rigor every other adapter test in this repo holds itself to.

import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ENV_KEYS = ["SECRETS_PROVIDER", "FINNOR_SECRET_IDS", "SECRET_REFRESH_MS", "ALLOW_PLAINTEXT_ENV_SECRETS", "AUTH_DEV_BYPASS", "NODE_ENV"] as const;
let savedEnv: Record<string, string | undefined> = {};

describe("secrets manager", () => {
  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    for (const k of ENV_KEYS) delete process.env[k];
    vi.resetModules();
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (k === "NODE_ENV") continue; // managed via vi.stubEnv/vi.unstubAllEnvs instead
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.doUnmock("@aws-sdk/client-secrets-manager");
    vi.doUnmock("@aws-sdk/client-ssm");
  });

  it("defaults to the env provider, unloaded until first call", async () => {
    const { secretProviderStatus } = await import("@finnor/security");
    expect(secretProviderStatus()).toEqual({ provider: "env", loaded: false, loadedAt: null });
  });

  it("ensureSecretsLoaded resolves cleanly on the env provider and marks itself loaded", async () => {
    const { ensureSecretsLoaded, secretProviderStatus } = await import("@finnor/security");
    await ensureSecretsLoaded();
    expect(secretProviderStatus().loaded).toBe(true);
  });

  it("refuses a production boot when AUTH_DEV_BYPASS is configured, even as 0", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("AUTH_DEV_BYPASS", "0");
    vi.stubEnv("ALLOW_PLAINTEXT_ENV_SECRETS", "1");
    const { ensureSecretsLoaded } = await import("@finnor/security");
    await expect(ensureSecretsLoaded()).rejects.toThrow(/AUTH_DEV_BYPASS/);
    vi.unstubAllEnvs();
  });

  it("refuses the env provider in production unless the loud emergency override is set", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const { ensureSecretsLoaded } = await import("@finnor/security");
    await expect(ensureSecretsLoaded()).rejects.toThrow(/requires SECRETS_PROVIDER/);
    process.env.ALLOW_PLAINTEXT_ENV_SECRETS = "1";
    await expect(ensureSecretsLoaded()).resolves.toBeUndefined();
  });

  it("aws-secrets-manager provider requires FINNOR_SECRET_IDS", async () => {
    process.env.SECRETS_PROVIDER = "aws-secrets-manager";
    const { ensureSecretsLoaded } = await import("@finnor/security");
    await expect(ensureSecretsLoaded()).rejects.toThrow(/requires FINNOR_SECRET_IDS/);
  });

  it("boots with mounted production secrets and never installs a partial bundle", async () => {
    const directory = await mkdtemp(join(tmpdir(), "finnor-mounted-secrets-"));
    try {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("SECRETS_PROVIDER", "mounted-files");
      vi.stubEnv("FINNOR_RUNTIME_SECRETS_DIR", directory);
      vi.stubEnv("FINNOR_SECRET_IDS", JSON.stringify({ TEST_RUNTIME_A: "one", TEST_RUNTIME_B: "two" }));
      vi.stubEnv("TEST_RUNTIME_A", undefined);
      vi.stubEnv("TEST_RUNTIME_B", undefined);
      await writeFile(join(directory, "one"), "first test value", { mode: 0o400 });

      const { ensureSecretsLoaded, secretProviderStatus } = await import("@finnor/security");
      await expect(ensureSecretsLoaded()).rejects.toThrow(/mounted runtime secret/i);
      expect(process.env.TEST_RUNTIME_A).toBeUndefined();
      expect(secretProviderStatus().loaded).toBe(false);

      await writeFile(join(directory, "two"), "second test value", { mode: 0o600 });
      await chmod(join(directory, "two"), 0o666);
      await expect(ensureSecretsLoaded()).rejects.toThrow(/mounted runtime secret/i);
      expect(process.env.TEST_RUNTIME_A).toBeUndefined();

      await chmod(join(directory, "two"), 0o400);
      vi.stubEnv("FINNOR_SECRET_IDS", JSON.stringify({ AUTH_DEV_BYPASS: "one" }));
      await expect(ensureSecretsLoaded()).rejects.toThrow(/mounted runtime secret/i);
      expect(process.env.AUTH_DEV_BYPASS).toBeUndefined();

      vi.stubEnv("FINNOR_SECRET_IDS", JSON.stringify({ TEST_RUNTIME_A: "../unmounted" }));
      await expect(ensureSecretsLoaded()).rejects.toThrow(/mounted runtime secret/i);

      vi.stubEnv("FINNOR_SECRET_IDS", JSON.stringify({ TEST_RUNTIME_A: "one", TEST_RUNTIME_B: "two" }));
      await Promise.all([ensureSecretsLoaded(), ensureSecretsLoaded()]);
      expect(secretProviderStatus()).toMatchObject({ provider: "mounted-files", loaded: true });
      expect(process.env.TEST_RUNTIME_A).toBe("first test value");
      expect(process.env.TEST_RUNTIME_B).toBe("second test value");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(["MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET", "PAGEINDEX_API_KEY", "STEEL_API_KEY"])("loads %s only on the heavy worker", async key => {
    const path = "/finnor/prod/tools/" + key.toLowerCase().replaceAll("_", "-");
    const send = vi.fn().mockResolvedValue({ Parameter: { Name: path, Type: "SecureString", Version: 1, Value: "fixture-value" } });
    vi.doMock("@aws-sdk/client-ssm", () => ({
      SSMClient: class { send = send; destroy() {} },
      GetParameterCommand: class { constructor(readonly input: unknown) {} },
    }));
    vi.stubEnv(key, undefined);
    vi.stubEnv("AWS_REGION", "us-east-1");
    vi.stubEnv("FINNOR_WORKER_RUNTIME", "ec2");
    vi.stubEnv("SECRETS_PROVIDER", "aws-secrets-manager");
    vi.stubEnv("FINNOR_SECRET_IDS", JSON.stringify({ [key]: "ssm:" + path + ":1" }));
    const { ensureSecretsLoaded } = await import("@finnor/security");
    for (const role of ["API", "REALTIME", "INTERACTIVE", "BACKGROUND"]) {
      vi.stubEnv("FINNOR_WORKLOAD_CLASS", role);
      await expect(ensureSecretsLoaded()).rejects.toThrow("Invalid worker tool parameter binding");
    }
    expect(send).not.toHaveBeenCalled();
    vi.stubEnv("FINNOR_WORKLOAD_CLASS", "HEAVY");
    await ensureSecretsLoaded();
    expect(process.env[key]).toBe("fixture-value");
  });

  it("pins encrypted EC2 provider keys to their worker, name and version", async () => {
    const path = "/finnor/prod/tools/parallel-api-key";
    const send = vi.fn().mockResolvedValue({ Parameter: { Name: path, Type: "SecureString", Version: 2, Value: "test-search" } });
    vi.doMock("@aws-sdk/client-ssm", () => ({
      SSMClient: class { send = send; destroy() {} },
      GetParameterCommand: class { constructor(readonly input: unknown) {} },
    }));
    vi.stubEnv("PARALLEL_API_KEY", undefined);
    vi.stubEnv("AWS_REGION", "us-east-1");
    vi.stubEnv("FINNOR_WORKER_RUNTIME", "ec2");
    vi.stubEnv("FINNOR_WORKLOAD_CLASS", "HEAVY");
    vi.stubEnv("SECRETS_PROVIDER", "aws-secrets-manager");
    vi.stubEnv("FINNOR_SECRET_IDS", JSON.stringify({ PARALLEL_API_KEY: "ssm:" + path + ":1" }));
    const { ensureSecretsLoaded } = await import("@finnor/security");
    await expect(ensureSecretsLoaded()).rejects.toThrow("Invalid worker tool parameter binding");
    vi.stubEnv("FINNOR_WORKLOAD_CLASS", "INTERACTIVE");
    vi.stubEnv("FINNOR_SECRET_IDS", JSON.stringify({ PARALLEL_API_KEY: "ssm:/finnor/prod/tools/steel-api-key:1" }));
    await expect(ensureSecretsLoaded()).rejects.toThrow("Invalid worker tool parameter binding");
    expect(send).not.toHaveBeenCalled();
    vi.stubEnv("FINNOR_SECRET_IDS", JSON.stringify({ PARALLEL_API_KEY: "ssm:" + path + ":1" }));
    await expect(ensureSecretsLoaded()).rejects.toThrow("Invalid encrypted tool parameter");
    expect(process.env.PARALLEL_API_KEY).toBeUndefined();
    vi.stubEnv("FINNOR_SECRET_IDS", JSON.stringify({ PARALLEL_API_KEY: "ssm:" + path + ":2" }));
    await ensureSecretsLoaded();
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ input: { Name: path + ":2", WithDecryption: true } }));
    expect(process.env.PARALLEL_API_KEY).toBe("test-search");
  });

  it("aws-secrets-manager: fetches a secret, sets process.env, dedupes concurrent calls, and retries on a transient failure", async () => {
    process.env.SECRETS_PROVIDER = "aws-secrets-manager";
    process.env.FINNOR_SECRET_IDS = JSON.stringify({ MY_TEST_KEY: "arn:aws:secretsmanager:us-east-1:123:secret:test" });

    let sendCalls = 0;
    vi.doMock("@aws-sdk/client-secrets-manager", () => {
      class FakeSecretsManagerClient {
        async send() {
          sendCalls++;
          if (sendCalls < 2) {
            const err = new Error("throttled");
            err.name = "ThrottlingException";
            throw err;
          }
          return { SecretString: JSON.stringify({ MY_TEST_KEY: "the-real-value" }) };
        }
      }
      class FakeGetSecretValueCommand {
        constructor(public input: unknown) {}
      }
      return { SecretsManagerClient: FakeSecretsManagerClient, GetSecretValueCommand: FakeGetSecretValueCommand };
    });

    const { ensureSecretsLoaded } = await import("@finnor/security");
    await Promise.all([ensureSecretsLoaded(), ensureSecretsLoaded()]); // concurrent — must dedupe to one in-flight fetch
    expect(process.env.MY_TEST_KEY).toBe("the-real-value");
    expect(sendCalls).toBe(2); // 1 retried failure + 1 success, not fetched twice for the concurrent pair
    delete process.env.MY_TEST_KEY;
  });

  it("malformed FINNOR_SECRET_IDS JSON throws a clear error, not a cryptic parse failure", async () => {
    process.env.SECRETS_PROVIDER = "aws-secrets-manager";
    process.env.FINNOR_SECRET_IDS = "{not valid json";
    const { ensureSecretsLoaded } = await import("@finnor/security");
    await expect(ensureSecretsLoaded()).rejects.toThrow(/FINNOR_SECRET_IDS is invalid JSON/);
  });

  it("FINNOR_SECRET_IDS as a JSON array (not an object) is rejected the same way", async () => {
    process.env.SECRETS_PROVIDER = "aws-secrets-manager";
    process.env.FINNOR_SECRET_IDS = '["not", "an", "object"]';
    const { ensureSecretsLoaded } = await import("@finnor/security");
    await expect(ensureSecretsLoaded()).rejects.toThrow(/FINNOR_SECRET_IDS is invalid JSON/);
  });

  it("does not retry a non-retryable AWS error (AccessDenied) — fails fast", async () => {
    process.env.SECRETS_PROVIDER = "aws-secrets-manager";
    process.env.FINNOR_SECRET_IDS = JSON.stringify({ MY_TEST_KEY: "arn:aws:secretsmanager:us-east-1:123:secret:test" });

    let sendCalls = 0;
    vi.doMock("@aws-sdk/client-secrets-manager", () => {
      class FakeSecretsManagerClient {
        async send() {
          sendCalls++;
          const err = new Error("nope");
          err.name = "AccessDeniedException";
          throw err;
        }
      }
      class FakeGetSecretValueCommand {
        constructor(public input: unknown) {}
      }
      return { SecretsManagerClient: FakeSecretsManagerClient, GetSecretValueCommand: FakeGetSecretValueCommand };
    });

    const { ensureSecretsLoaded } = await import("@finnor/security");
    await expect(ensureSecretsLoaded()).rejects.toThrow();
    expect(sendCalls).toBe(1);
  });

  it("reads tenant references without env mutation and supports stage/id rotation selectors", async () => {
    const inputs: Array<Record<string, string>> = [];
    vi.doMock("@aws-sdk/client-secrets-manager", () => {
      class FakeSecretsManagerClient {
        async send(command: { input: Record<string, string> }) {
          inputs.push(command.input);
          return { SecretString: JSON.stringify({ secretKey: "resolved-value" }) };
        }
      }
      class FakeGetSecretValueCommand {
        constructor(public input: Record<string, string>) {}
      }
      return { SecretsManagerClient: FakeSecretsManagerClient, GetSecretValueCommand: FakeGetSecretValueCommand };
    });
    const before = process.env.STRIPE_SECRET_KEY;
    const { readAwsSecretReference } = await import("@finnor/security");
    await readAwsSecretReference("finnor/tenants/tenant-a/stripe", "stage:AWSCURRENT");
    await readAwsSecretReference("finnor/tenants/tenant-a/stripe", "id:version-id-1");
    expect(inputs).toEqual([
      { SecretId: "finnor/tenants/tenant-a/stripe", VersionStage: "AWSCURRENT" },
      { SecretId: "finnor/tenants/tenant-a/stripe", VersionId: "version-id-1" },
    ]);
    expect(process.env.STRIPE_SECRET_KEY).toBe(before);
  });
});
