import {env as runtimeEnvironment} from 'node:process';
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";

type Provider = "env" | "aws-secrets-manager" | "mounted-files";
let initialization: Promise<void> | null = null;
let loadedAt = 0;
let loadedConfiguration: string | undefined;
let installedNames: string[] = [];

function configurationKey(): string {
  const env = process.env;
  return JSON.stringify([provider(), env.FINNOR_SECRET_IDS, env.FINNOR_RUNTIME_SECRETS_DIR,
    env.NODE_ENV, env.AUTH_DEV_BYPASS, env.ALLOW_PLAINTEXT_ENV_SECRETS, env.AWS_REGION, env.AWS_BEDROCK_REGION,
    env.AWS_ENDPOINT_URL_SECRETS_MANAGER, env.FINNOR_WORKER_RUNTIME, env.FINNOR_WORKLOAD_CLASS]);
}
type SecretReferenceReader = (secretId: string, version?: string) => Promise<Record<string, string>>;
let secretReferenceReaderOverride: SecretReferenceReader | null = null;

function provider(): Provider {
  const configured = process.env.SECRETS_PROVIDER;
  return configured === "aws-secrets-manager" || configured === "mounted-files" ? configured : "env";
}

function mappings(): Record<string, string> {
  const raw = process.env.FINNOR_SECRET_IDS ?? "{}";
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || Array.isArray(value) || typeof value !== "object") throw new Error("must be an object");
    const entries: Array<[string, unknown]> = Object.entries(value);
    const references = entries.filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0);
    if (references.length !== entries.length) throw new Error("references must be non-empty strings");
    return Object.fromEntries(references);
  } catch (error) {
    throw new Error(`FINNOR_SECRET_IDS is invalid JSON: ${(error as Error).message}`);
  }
}

const runtimeControlKeys = new Set([
  "AUTH_DEV_BYPASS", "ALLOW_PLAINTEXT_ENV_SECRETS", "NODE_ENV", "NODE_OPTIONS",
  "SECRETS_PROVIDER", "SECRET_REFRESH_MS", "FINNOR_SECRET_IDS", "FINNOR_RUNTIME_SECRETS_DIR",
  "FINNOR_CONFIGURED_TOOLS", "FINNOR_ENVIRONMENT", "FINNOR_COMMIT_SHA", "FINNOR_BUILD_ID", "FINNOR_VERSION", "FINNOR_RELEASE_SOURCE",
]);

async function readMountedRuntimeSecrets(map: Record<string, string>): Promise<Record<string, string>> {
  const directory = process.env.FINNOR_RUNTIME_SECRETS_DIR ?? "/run/secrets/finnor";
  if (!isAbsolute(directory)) throw new Error("Mounted runtime secret directory must be absolute");

  const secrets: Record<string, string> = {};
  for (const [name, file] of Object.entries(map)) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(name) || runtimeControlKeys.has(name) || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(file)) {
      throw new Error("Invalid mounted runtime secret mapping");
    }
    try {
      const handle = await open(join(directory, file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || (stat.mode & 0o022) !== 0) throw new Error("Invalid secret file");
        const value = await handle.readFile("utf8");
        if (!value || value.includes("\0")) throw new Error("Invalid secret value");
        secrets[name] = value;
      } finally {
        await handle.close();
      }
    } catch {
      throw new Error(`Mounted runtime secret is unavailable for ${name}`);
    }
  }
  return secrets;
}

function isRetryableAwsError(err: unknown): boolean {
  const name = (err as { name?: string })?.name ?? "";
  // Access/not-found problems never resolve on retry — fail fast instead of burning
  // 3 attempts (~1.75s of backoff) on a guaranteed-to-fail call, same reasoning as
  // packages/tools/src/wrap.ts's IntegrationError.retryable distinction.
  return !/AccessDenied|ResourceNotFoundException|InvalidRequestException|DecryptionFailure/.test(name);
}

function versionSelector(version?: string): { VersionId?: string; VersionStage?: string } {
  if (!version) return {};
  if (version.startsWith("id:")) return { VersionId: version.slice(3) };
  return { VersionStage: version.startsWith("stage:") ? version.slice(6) : version };
}

async function readAwsSecretOnce(client: SecretsManagerClient, secretId: string, version?: string): Promise<Record<string, string>> {
  const { GetSecretValueCommand } = await import("@aws-sdk/client-secrets-manager");
  const response = await client.send(new GetSecretValueCommand({ SecretId: secretId, ...versionSelector(version) }));
  const raw = response.SecretString ?? (response.SecretBinary ? Buffer.from(response.SecretBinary as Uint8Array).toString("utf8") : "");
  if (!raw) throw new Error(`Secret ${secretId} had no value`);
  try {
    const value = JSON.parse(raw) as unknown;
    if (value && !Array.isArray(value) && typeof value === "object") {
      return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
    }
  } catch {
    // Single-value secrets are supported below.
  }
  return { value: raw };
}

/** 3 attempts, exponential backoff + jitter — same shape as packages/tools/src/wrap.ts's
 *  wrappedCall, so this codebase has exactly one retry convention, not two. */
async function readAwsSecret(client: SecretsManagerClient, secretId: string, version?: string): Promise<Record<string, string>> {
  const attempts = 3;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await readAwsSecretOnce(client, secretId, version);
    } catch (err) {
      lastErr = err;
      if (!isRetryableAwsError(err) || attempt === attempts) break;
      const jitter = Math.random() * 100;
      await new Promise((r) => setTimeout(r, 250 * 2 ** (attempt - 1) + jitter));
    }
  }
  throw lastErr;
}

/** Read one opaque AWS secret reference without mutating process.env. Tenant-scoped
 * credential resolution uses this path; ensureSecretsLoaded remains the explicit
 * legacy/system bootstrap for process-wide infrastructure secrets. */
export async function readAwsSecretReference(secretId: string, version?: string): Promise<Record<string, string>> {
  if (secretReferenceReaderOverride) return secretReferenceReaderOverride(secretId, version);
  const { SecretsManagerClient } = await import("@aws-sdk/client-secrets-manager");
  const client = new SecretsManagerClient({ region: process.env.AWS_REGION ?? process.env.AWS_BEDROCK_REGION ?? "us-east-1" });
  return readAwsSecret(client, secretId, version);
}

export function setAwsSecretReaderForTesting(reader: SecretReferenceReader | null): void {
  secretReferenceReaderOverride = reader;
}

type SecretWriter = (secretId: string, value: Record<string, string>) => Promise<string>;
let secretWriterOverride: SecretWriter | null = null;

/** Create or rotate one tenant-scoped JSON secret and return an immutable VersionId.
 * Secret values never enter logs or Postgres. AccessDenied and malformed requests
 * fail closed; only ResourceNotFound selects the create path. */
export async function writeAwsSecretReference(secretId: string, value: Record<string, string>): Promise<string> {
  if (!secretId.trim() || Object.keys(value).length === 0 || Object.values(value).some((entry) => typeof entry !== "string")) {
    throw new Error("A non-empty managed-secret reference and string bundle are required");
  }
  if (secretWriterOverride) return secretWriterOverride(secretId, value);
  const { CreateSecretCommand, PutSecretValueCommand, SecretsManagerClient } = await import("@aws-sdk/client-secrets-manager");
  const client = new SecretsManagerClient({ region: process.env.AWS_REGION ?? process.env.AWS_BEDROCK_REGION ?? "us-east-1" });
  const SecretString = JSON.stringify(value);
  try {
    const response = await client.send(new PutSecretValueCommand({ SecretId: secretId, SecretString }));
    if (!response.VersionId) throw new Error("Secrets Manager did not return a version id");
    return response.VersionId;
  } catch (error) {
    if ((error as { name?: string }).name !== "ResourceNotFoundException") throw error;
    const response = await client.send(new CreateSecretCommand({ Name: secretId, SecretString }));
    if (!response.VersionId) throw new Error("Secrets Manager did not return a version id");
    return response.VersionId;
  }
}

export function setAwsSecretWriterForTesting(writer: SecretWriter | null): void {
  secretWriterOverride = writer;
}

// Only the EC2 worker may resolve these release-pinned provider parameters.
// A new credential version requires a new release, so routine DB refreshes
// need not repeatedly decrypt the same tool key.
const pinnedTools = new Map<string, string>();
const plannerKeys = new Set(["PARALLEL_API_KEY", "EXA_API_KEY", "FIRECRAWL_API_KEY"]);
const heavyKeys = new Set(["STEEL_API_KEY", "PAGEINDEX_API_KEY", "MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET"]);
const sharedKeys = new Set(["EMBEDDINGS_API_KEY", "LANGFUSE_PUBLIC_KEY", "LANGFUSE_SECRET_KEY"]);

async function readToolParameter(name: string, reference: string): Promise<string> {
  const role = process.env.FINNOR_WORKLOAD_CLASS;
  const planner = role === "INTERACTIVE" || role === "BACKGROUND";
  const allowed = (planner && plannerKeys.has(name)) ||
    ((planner || role === "HEAVY") && sharedKeys.has(name)) ||
    (role === "HEAVY" && heavyKeys.has(name));
  const path = "/finnor/prod/tools/" + name.toLowerCase().replaceAll("_", "-");
  const version = reference.slice(reference.lastIndexOf(":") + 1);
  if (!allowed || process.env.FINNOR_WORKER_RUNTIME !== "ec2" || process.env.AWS_REGION !== "us-east-1" ||
      !/^[1-9][0-9]{0,8}$/.test(version) || reference !== "ssm:" + path + ":" + version) {
    throw new Error("Invalid worker tool parameter binding");
  }
  const cached = pinnedTools.get(reference);
  if (cached) return cached;
  const { SSMClient, GetParameterCommand } = await import("@aws-sdk/client-ssm");
  const ssm = new SSMClient({ region: "us-east-1", ignoreConfiguredEndpointUrls: true });
  try {
    const { Parameter: parameter } = await ssm.send(new GetParameterCommand({
      Name: path + ":" + version, WithDecryption: true,
    }));
    if (parameter?.Type !== "SecureString" || parameter.Name !== path || parameter.Version !== Number(version) ||
        !parameter.Value?.trim() || parameter.Value.includes("\0")) {
      throw new Error("Invalid encrypted tool parameter");
    }
    pinnedTools.set(reference, parameter.Value);
    return parameter.Value;
  } finally {
    ssm.destroy();
  }
}

/** Loads managed secrets into process memory only; never logs a secret value. */
export async function ensureSecretsLoaded(): Promise<void> {
  const refreshMs = Number(process.env.SECRET_REFRESH_MS ?? 300_000);
  const configuration = configurationKey();
  if (initialization) {
    await initialization;
    if (configuration !== configurationKey()) throw new Error("Runtime configuration changed during refresh");
    return;
  }
  const age = Date.now() - loadedAt;
  if (loadedAt && loadedConfiguration === configuration && age >= 0 && age < refreshMs) return;
  initialization = (async () => {
    // A5.T3: dev-header auth is test/local-only. Treat *any* configured value as a
    // production configuration error rather than relying on a future parser to
    // interpret "0" or another non-empty value safely. API routes and the worker both
    // call this at their entry boundary, so neither can start under this posture.
    if (runtimeEnvironment.NODE_ENV === "production" && Object.hasOwn(process.env, "AUTH_DEV_BYPASS")) {
      console.error("[security] production refused: AUTH_DEV_BYPASS must be unset");
      throw new Error("Production refuses to boot while AUTH_DEV_BYPASS is configured");
    }
    const backend = provider();
    if (backend === "env") {
      if (runtimeEnvironment.NODE_ENV === "production" && process.env.ALLOW_PLAINTEXT_ENV_SECRETS !== "1") {
        // The only env-provider production path is a deliberate, noisy emergency
        // override. Normal production boot must prove its managed provider instead.
        console.error("[security] production requires a managed runtime secret provider");
        throw new Error("Production requires SECRETS_PROVIDER=aws-secrets-manager or mounted-files");
      }
      return;
    }
    const map = mappings();
    if (Object.keys(map).length === 0) throw new Error(`SECRETS_PROVIDER=${backend} requires FINNOR_SECRET_IDS`);
    const names = Object.keys(map);
    // Removing a binding requires a drained process. A live refresh must never
    // leave a retired binding behind in the process-wide environment.
    if (installedNames.some(name => !Object.hasOwn(map, name))) {
      throw new Error("Runtime secret removal requires a drained restart");
    }
    let staged: Record<string, string>;
    if (backend === "mounted-files") {
      staged = await readMountedRuntimeSecrets(map);
    } else {
      const { SecretsManagerClient } = await import("@aws-sdk/client-secrets-manager");
      const client = new SecretsManagerClient({ region: process.env.AWS_REGION ?? process.env.AWS_BEDROCK_REGION ?? "us-east-1" });
      const bundles = new Map<string, Record<string, string>>();
      staged = {};
      try {
        for (const [envName, secretId] of Object.entries(map)) {
          if (!/^[A-Z][A-Z0-9_]*$/.test(envName) || runtimeControlKeys.has(envName)) {
            throw new Error("Invalid managed runtime secret mapping");
          }
          if (secretId.startsWith("ssm:")) {
            staged[envName] = await readToolParameter(envName, secretId);
            continue;
          }
          // Multiple fields in one secret must come from one provider version.
          const secret = bundles.get(secretId) ?? await readAwsSecret(client, secretId);
          bundles.set(secretId, secret);
          const value = secret[envName] ?? secret.value;
          if (!value?.trim() || value.includes("\0")) throw new Error(`Managed runtime secret unavailable for ${envName}`);
          staged[envName] = value;
        }
      } finally { client.destroy?.(); }
    }
    if (configuration !== configurationKey()) throw new Error("Runtime configuration changed during refresh");
    // Publish in one synchronous turn only after every read succeeds. New DB
    // borrowers select the new pool and in-flight transactions drain on the old one.
    Object.assign(process.env, staged);
    installedNames = names;
  })();
  try {
    await initialization;
    loadedConfiguration = configuration;
    loadedAt = Date.now();
  } catch (error) {
    loadedAt = 0;
    throw error;
  } finally {
    initialization = null;
  }
}

export function secretProviderStatus(): { provider: Provider; loaded: boolean; loadedAt: string | null } {
  return { provider: provider(), loaded: loadedAt > 0, loadedAt: loadedAt ? new Date(loadedAt).toISOString() : null };
}
