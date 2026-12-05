import { createHash } from "node:crypto";
import type pg from "pg";
import type { JobRetrySafety } from "./compute-contract";

type QueryClient = Pick<pg.PoolClient, "query">;
const SHA = /^sha256:[0-9a-f]{64}$/;
export const EXECUTION_WORKER_CAPABILITIES = ["execute", "finish", "readback", "result", "continue"] as const;
export const EXECUTION_CAPABILITIES = ["produce", ...EXECUTION_WORKER_CAPABILITIES] as const;
export type ExecutionCapability = typeof EXECUTION_CAPABILITIES[number];

export function executionCanonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) throw new Error("EXECUTION_CONTRACT_NON_JSON_VALUE");
    return encoded;
  }
  if (Array.isArray(value)) return `[${value.map(executionCanonicalJson).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, child]) => `${JSON.stringify(key)}:${executionCanonicalJson(child)}`).join(",")}}`;
}
export function executionDigest(value: unknown): string {
  return `sha256:${createHash("sha256").update(executionCanonicalJson(value)).digest("hex")}`;
}
const bytesDigest = (value: Uint8Array | string): string => `sha256:${createHash("sha256").update(value).digest("hex")}`;

/** Each semantic component resolves to original source bytes or a separately
 * checked schema artifact. A protocol number or environment SHA is insufficient. */
export interface ExecutionContractDescriptor {
  schema: "finnor.execution-contract.v1";
  jobType: string;
  protocolVersion: number;
  retrySafety: JobRetrySafety;
  leaseRecovery: "backoff" | "immediate_after_expiry";
  payload: Readonly<Record<string, string>>;
  effect: Readonly<Record<string, string>>;
  result: Readonly<Record<string, string>>;
  continuation: Readonly<Record<string, string>>;
  originalSourceRevision: string;
}
export interface ExecutionContract {
  id: string;
  descriptor: ExecutionContractDescriptor;
}
export function defineExecutionContract(descriptor: ExecutionContractDescriptor): ExecutionContract {
  if (descriptor.schema !== "finnor.execution-contract.v1" || !descriptor.jobType.trim()
    || !Number.isInteger(descriptor.protocolVersion) || descriptor.protocolVersion < 1 || descriptor.protocolVersion > 1000
    || !/^[0-9a-f]{40}$/.test(descriptor.originalSourceRevision)
    || !["pure", "locally_idempotent", "durably_effect_guarded", "reconcilable", "unsafe_legacy"].includes(descriptor.retrySafety)
    || !["backoff", "immediate_after_expiry"].includes(descriptor.leaseRecovery)
    || (descriptor.leaseRecovery === "immediate_after_expiry" && descriptor.retrySafety !== "locally_idempotent")) {
    throw new Error("EXECUTION_CONTRACT_INVALID");
  }
  for (const component of [descriptor.payload, descriptor.effect, descriptor.result, descriptor.continuation]) {
    if (!component || Object.keys(component).length === 0 || Object.entries(component).some(([path, digest]) =>
      !path || path.startsWith("/") || path.split("/").includes("..") || !SHA.test(digest))) {
      throw new Error("EXECUTION_CONTRACT_REQUIRES_SOURCE_BOUND_SEMANTICS");
    }
  }
  const copy = JSON.parse(executionCanonicalJson(descriptor)) as ExecutionContractDescriptor;
  return Object.freeze({ id: executionDigest(copy), descriptor: copy });
}

export interface JobAcceptanceReceipt {
  jobId: string;
  acceptedAt: string;
  executionContractId: string | null;
  acceptedPayloadDigest: string | null;
  contractProvenance: "legacy_unknown" | "accepted" | "legacy_adopted";
  duplicate: boolean;
}
export interface AcceptJobInput {
  tenantId: string | null;
  type: string;
  payload: Record<string, unknown>;
  idempotencyKey?: string;
  lane?: "interactive" | "batch";
  priority?: number;
  protocolVersion?: number;
  retrySafety?: JobRetrySafety;
  runAt?: Date;
}
/** The trigger derives the accepted contract from the original semantic parent.
 * Conflict equality is checked inside the INSERT arbitration, including direct
 * old-build producer conflicts. Exact replay returns the original receipt. */
export async function acceptJobTx(client: QueryClient, input: AcceptJobInput): Promise<JobAcceptanceReceipt> {
  const result = await client.query<JobAcceptanceReceipt>(`
    INSERT INTO finnor_os.jobs(tenant_id,type,payload,idempotency_key,lane,priority,protocol_version,retry_safety,run_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,coalesce($9::timestamptz,clock_timestamp()))
    ON CONFLICT(idempotency_key) DO UPDATE SET run_at=CASE
      WHEN $9::timestamptz IS NOT NULL AND jobs.status='queued' THEN least(jobs.run_at,EXCLUDED.run_at)
      ELSE jobs.run_at END
    WHERE jobs.tenant_id IS NOT DISTINCT FROM EXCLUDED.tenant_id AND jobs.type=EXCLUDED.type
      AND jobs.payload=EXCLUDED.payload AND jobs.protocol_version=EXCLUDED.protocol_version
      AND jobs.lane=EXCLUDED.lane AND jobs.priority=EXCLUDED.priority
      AND jobs.execution_contract_id IS NOT DISTINCT FROM EXCLUDED.execution_contract_id
    RETURNING id AS "jobId",accepted_at::text AS "acceptedAt",execution_contract_id AS "executionContractId",
      accepted_payload_digest AS "acceptedPayloadDigest",contract_provenance AS "contractProvenance",(xmax<>0) AS duplicate`,
  [input.tenantId, input.type, JSON.stringify(input.payload), input.idempotencyKey ?? null,
    input.lane ?? "batch", input.priority ?? 0, input.protocolVersion ?? 1,
    input.retrySafety ?? "unsafe_legacy", input.runAt ?? null]);
  if (!result.rows[0]) throw new Error("JOB_ACCEPTANCE_IDEMPOTENCY_CONFLICT");
  return result.rows[0];
}

export interface ExecutionInstallReceipt {
  schema: "finnor.execution-install.v1";
  sourceRevision: string;
  command: readonly string[];
  exitCode: 0;
  nodeVersion: string;
  lockfileDigests: Readonly<Record<string, string>>;
  outputDigest: string;
}
export interface InstalledExecutionArtifact {
  digest: string;
  releaseSha: string;
  manifest: {
    schema: "finnor.installed-execution-artifact.v1";
    sourceRevision: string;
    sourceTree: string;
    sourceFiles: Readonly<Record<string, string>>;
    dependencyTreeDigest: string;
    dependencyFileCount: number;
    aliasOwners: Readonly<Record<string, string>>;
    nodeVersion: string;
    nodeExecutableDigest: string;
    lockfileDigests: Readonly<Record<string, string>>;
  };
  installReceipt: ExecutionInstallReceipt;
}
const verifiedArtifacts = new WeakMap<InstalledExecutionArtifact, { root: string; immutableDigest: string }>();
export interface ExecutionConformanceReceipt {
  schema: "finnor.execution-conformance.v1";
  artifactDigest: string;
  contractIds: readonly string[];
  checks: readonly { contractId: string; capability: ExecutionCapability; id: string; passed: true; expected: unknown; observed: unknown }[];
  capabilities: readonly { contractId: string; capability: ExecutionCapability; checkIds: readonly string[] }[];
  checkerSourceRevision: string;
  checkerSourceTree: string;
  runnerDigest: string;
  outputDigest: string;
  exitCode: 0;
}
const verifiedConformance = new WeakMap<ExecutionConformanceReceipt, string>();

/** Verify an already installed immutable checkout. Hash actual dependency bytes,
 * including local @finnor alias owners, rather than trusting package-lock alone.
 * Absolute host paths are deliberately absent from the durable manifest. */
export async function verifyInstalledExecutionArtifact(input: {
  root: string;
  releaseSha: string;
  installationReceipt: ExecutionInstallReceipt;
}): Promise<InstalledExecutionArtifact> {
  const { readFile, readdir, lstat, realpath, readlink } = await import("node:fs/promises");
  const { resolve, relative, join, sep } = await import("node:path");
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const exec = promisify(execFile);
  const root = await realpath(input.root);
  const git = async (...args: string[]) => (await exec("git", ["-C", root, ...args], { maxBuffer: 32 * 1024 * 1024 })).stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(input.releaseSha) || await git("rev-parse", "HEAD") !== input.releaseSha) {
    throw new Error("EXECUTION_ARTIFACT_REVISION_MISMATCH");
  }
  const scopes = ["finnor-os/apps", "finnor-os/packages", "finnor-os/package.json", "finnor-os/package-lock.json",
    "finnor-os/tsconfig.json", "finnor-os/tsconfig.base.json", "package.json", "package-lock.json"];
  if (await git("status", "--porcelain", "--untracked-files=all", "--", ...scopes)) {
    throw new Error("EXECUTION_ARTIFACT_DIRTY_SOURCE");
  }
  const tracked = (await exec("git", ["-C", root, "ls-files", "-z", "--", ...scopes], { maxBuffer: 32 * 1024 * 1024 })).stdout
    .split("\0").filter(Boolean).sort();
  if (!tracked.includes("finnor-os/apps/worker/src/queue.ts")) throw new Error("EXECUTION_ARTIFACT_WORKER_MISSING");
  const sourceFiles: Record<string, string> = {};
  for (const path of tracked) sourceFiles[path] = bytesDigest(await readFile(join(root, path)));
  const lockfileDigests = Object.fromEntries(Object.entries(sourceFiles).filter(([p]) => p.endsWith("package-lock.json")));
  const receipt = input.installationReceipt;
  if (receipt.schema !== "finnor.execution-install.v1" || receipt.sourceRevision !== input.releaseSha || receipt.exitCode !== 0
    || receipt.nodeVersion !== process.version || !receipt.command.includes("ci") || !SHA.test(receipt.outputDigest)
    || executionCanonicalJson(receipt.lockfileDigests) !== executionCanonicalJson(lockfileDigests)) {
    throw new Error("EXECUTION_INSTALL_RECEIPT_MISMATCH");
  }
  const dependencies: Record<string, string> = {};
  const aliasOwners: Record<string, string> = {};
  const lock = JSON.parse(await readFile(join(root, "finnor-os/package-lock.json"), "utf8")) as {
    packages?: Record<string, { version?: string; link?: boolean; resolved?: string; optional?: boolean; os?: string[]; cpu?: string[] }> };
  const dependencyRoot = join(root, "finnor-os/node_modules");
  const visit = async (directory: string): Promise<void> => {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(directory, entry.name), name = relative(root, path).split(sep).join("/");
      if (entry.isDirectory()) await visit(path);
      else if (entry.isSymbolicLink()) {
        const target = await realpath(path), local = relative(root, target).split(sep).join("/");
        if (local.startsWith("../") || local === "..") throw new Error(`EXECUTION_DEPENDENCY_ESCAPES_ARTIFACT:${name}`);
        dependencies[name] = bytesDigest(`symlink:${await readlink(path)}:${local}`);
        if (/^finnor-os\/node_modules\/@finnor\/[^/]+$/.test(name)) {
          const declared = lock.packages?.[`node_modules/@finnor/${entry.name}`];
          if (!declared?.link || !declared.resolved || !(await lstat(target)).isDirectory()) throw new Error(`EXECUTION_ALIAS_OWNER_MISMATCH:${name}`);
          const expected = relative(root, resolve(root, "finnor-os", declared.resolved)).split(sep).join("/");
          const metadataPath = `${local}/package.json`;
          if (local !== expected || !sourceFiles[metadataPath]
            || (JSON.parse(await readFile(join(target, "package.json"), "utf8")) as { name?: string }).name !== `@finnor/${entry.name}`) {
            throw new Error(`EXECUTION_ALIAS_OWNER_MISMATCH:${name}`);
          }
          aliasOwners[`@finnor/${entry.name}`] = local;
        }
      } else if (entry.isFile()) dependencies[name] = bytesDigest(await readFile(path));
      else throw new Error(`EXECUTION_DEPENDENCY_NOT_REGULAR:${name}`);
    }
  };
  await visit(dependencyRoot);
  if (Object.keys(aliasOwners).length === 0 || !aliasOwners["@finnor/db"]) throw new Error("EXECUTION_LOCAL_ALIASES_MISSING");
  for (const [path, pkg] of Object.entries(lock.packages ?? {})) {
    if (!path.startsWith("node_modules/") || pkg.link || !pkg.version) continue;
    if (pkg.os && !pkg.os.includes(process.platform) || pkg.cpu && !pkg.cpu.includes(process.arch)) continue;
    const installed = resolve(root, "finnor-os", path, "package.json");
    try {
      const meta = JSON.parse(await readFile(installed, "utf8")) as { version?: string };
      if (meta.version !== pkg.version) throw new Error(`EXECUTION_DEPENDENCY_VERSION_MISMATCH:${path}`);
    } catch (error) {
      if (pkg.optional && (error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
  }
  const manifest: InstalledExecutionArtifact["manifest"] = {
    schema: "finnor.installed-execution-artifact.v1", sourceRevision: input.releaseSha,
    sourceTree: await git("rev-parse", "HEAD^{tree}"), sourceFiles,
    dependencyTreeDigest: executionDigest(dependencies), dependencyFileCount: Object.keys(dependencies).length,
    aliasOwners, nodeVersion: process.version, nodeExecutableDigest: bytesDigest(await readFile(process.execPath)), lockfileDigests,
  };
  const artifact = Object.freeze({ digest: executionDigest(manifest), releaseSha: input.releaseSha, manifest,
    installReceipt: JSON.parse(executionCanonicalJson(receipt)) as ExecutionInstallReceipt });
  verifiedArtifacts.set(artifact, { root, immutableDigest: executionDigest(artifact) });
  return artifact;
}

/** The admission token is created only after an actual independent checker
 * process exits successfully. The checked report binds each original contract,
 * declared expectations and observed outcomes to the installed artifact. */
export async function runExecutionContractConformance(input: {
  artifact: InstalledExecutionArtifact;
  contracts: readonly ExecutionContract[];
  checker: { root: string; sourceRevision: string; path: string; digest: string };
  args?: readonly string[];
  requirements: readonly { contractId: string; capability: ExecutionCapability; checks: readonly { id: string; expected: unknown }[] }[];
  env?: Readonly<Record<string, string>>;
  timeoutMs?: number;
}): Promise<ExecutionConformanceReceipt> {
  const evidence = verifiedArtifacts.get(input.artifact);
  if (!evidence || executionDigest(input.artifact) !== evidence.immutableDigest) throw new Error("EXECUTION_ARTIFACT_NOT_VERIFIED");
  if (!input.requirements.length || !input.contracts.length || input.requirements.some(requirement =>
    !input.contracts.some(c => c.id === requirement.contractId) || !EXECUTION_CAPABILITIES.includes(requirement.capability)
    || !requirement.checks.length || requirement.checks.some(check => !check.id || check.expected === undefined))) {
    throw new Error("EXECUTION_CONFORMANCE_REQUIRED");
  }
  const { readFile, realpath } = await import("node:fs/promises");
  const { resolve, relative } = await import("node:path");
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const exec = promisify(execFile), checkerRoot = await realpath(input.checker.root);
  const runnerPath = await realpath(resolve(checkerRoot, input.checker.path));
  if (relative(checkerRoot, runnerPath).startsWith("..")) throw new Error("EXECUTION_CHECKER_SOURCE_ESCAPE");
  const git = async (...args: string[]) => (await exec("git", ["-C", checkerRoot, ...args], { maxBuffer: 32 * 1024 * 1024 })).stdout.trim();
  if (await git("rev-parse", "HEAD") !== input.checker.sourceRevision || await git("status", "--porcelain", "--untracked-files=all")) {
    throw new Error("EXECUTION_CHECKER_SOURCE_NOT_PINNED");
  }
  await git("ls-files", "--error-unmatch", "--", input.checker.path);
  const runnerDigest = bytesDigest(await readFile(runnerPath));
  if (runnerDigest !== input.checker.digest) throw new Error("EXECUTION_CHECKER_DIGEST_MISMATCH");
  const checkerSourceTree = await git("rev-parse", "HEAD^{tree}");
  const { stdout, stderr } = await exec(process.execPath, [runnerPath, ...(input.args ?? [])], {
    cwd: evidence.root, timeout: input.timeoutMs ?? 120_000, maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, ...input.env, FINNOR_EXECUTION_ARTIFACT_DIGEST: input.artifact.digest,
      FINNOR_EXECUTION_ARTIFACT_ROOT: evidence.root, FINNOR_EXECUTION_CONTRACT_IDS: JSON.stringify(input.contracts.map(c => c.id).sort()) },
  });
  const reportLine = stdout.split(/\r?\n/).reverse().find(line => line.startsWith("EXECUTION_CONFORMANCE_RESULT "));
  if (!reportLine) throw new Error("EXECUTION_CONFORMANCE_REPORT_MISSING");
  const report = JSON.parse(reportLine.slice("EXECUTION_CONFORMANCE_RESULT ".length)) as Pick<ExecutionConformanceReceipt, "artifactDigest" | "contractIds" | "checks">;
  if (report.artifactDigest !== input.artifact.digest
    || executionCanonicalJson([...report.contractIds].sort()) !== executionCanonicalJson(input.contracts.map(c => c.id).sort())
    || !Array.isArray(report.checks) || input.requirements.some(requirement => requirement.checks.some(expected =>
      !report.checks.some(c => c.id === expected.id && c.contractId === requirement.contractId && c.capability === requirement.capability
        && c.passed === true && c.expected !== undefined && c.observed !== undefined
        && executionCanonicalJson(c.expected) === executionCanonicalJson(expected.expected)
        && executionCanonicalJson(c.observed) === executionCanonicalJson(expected.expected))))
    || report.checks.some(c => c.passed !== true)) {
    throw new Error("EXECUTION_CONFORMANCE_FAILED");
  }
  const observedArtifact = await verifyInstalledExecutionArtifact({ root: evidence.root,
    releaseSha: input.artifact.releaseSha, installationReceipt: input.artifact.installReceipt });
  if (observedArtifact.digest !== input.artifact.digest) throw new Error("EXECUTION_ARTIFACT_CHANGED_DURING_CONFORMANCE");
  const receipt: ExecutionConformanceReceipt = Object.freeze({ schema: "finnor.execution-conformance.v1",
    artifactDigest: input.artifact.digest, contractIds: [...report.contractIds].sort(), checks: report.checks,
    capabilities: input.requirements.map(r => ({ contractId: r.contractId, capability: r.capability, checkIds: r.checks.map(c => c.id) })),
    checkerSourceRevision: input.checker.sourceRevision, checkerSourceTree,
    runnerDigest, outputDigest: bytesDigest(stdout + stderr), exitCode: 0 });
  verifiedConformance.set(receipt, executionDigest(receipt));
  return receipt;
}

/** Operator connection only. The database grants no registry writes to app or
 * worker roles. This helper deliberately cannot accept deserialized booleans as
 * a substitute for the artifact verifier and executed conformance checker. */
export async function admitExecutionArtifact(client: QueryClient, input: {
  artifact: InstalledExecutionArtifact;
  conformanceReceipt: ExecutionConformanceReceipt;
  contracts: readonly ExecutionContract[];
}): Promise<{ artifactDigest: string; contractSetId: string }> {
  const verified = verifiedArtifacts.get(input.artifact);
  if (!verified || executionDigest(input.artifact) !== verified.immutableDigest
    || verifiedConformance.get(input.conformanceReceipt) !== executionDigest(input.conformanceReceipt)
    || input.conformanceReceipt.artifactDigest !== input.artifact.digest
    || executionCanonicalJson(input.contracts.map(c => c.id).sort()) !== executionCanonicalJson(input.conformanceReceipt.contractIds)) {
    throw new Error("EXECUTION_ADMISSION_REQUIRES_VERIFIED_ARTIFACT_AND_CONFORMANCE");
  }
  const contractIds = input.contracts.map(contract => {
    if (defineExecutionContract(contract.descriptor).id !== contract.id) throw new Error("EXECUTION_CONTRACT_DIGEST_MISMATCH");
    return contract.id;
  }).sort();
  for (const contract of input.contracts) {
    const originalManifest = contract.descriptor.originalSourceRevision === input.artifact.releaseSha
      ? input.artifact.manifest
      : (await client.query<{ manifest: InstalledExecutionArtifact["manifest"] }>(
        "SELECT manifest FROM finnor_os.execution_artifacts WHERE release_sha=$1 ORDER BY admitted_at LIMIT 1",
        [contract.descriptor.originalSourceRevision])).rows[0]?.manifest;
    if (!originalManifest || [contract.descriptor.payload, contract.descriptor.effect,
      contract.descriptor.result, contract.descriptor.continuation].some(component =>
      Object.entries(component).some(([path, digest]) => originalManifest.sourceFiles[path] !== digest))) {
      throw new Error("EXECUTION_CONTRACT_ORIGINAL_SOURCE_NOT_VERIFIED");
    }
  }
  const descriptor = { schema: "finnor.execution-contract-set.v1", contractIds };
  const contractSetId = executionDigest(descriptor);
  await client.query("BEGIN");
  try {
    await client.query("SELECT singleton FROM finnor_os.execution_release_policy WHERE singleton FOR UPDATE");
    for (const contract of input.contracts) {
      await client.query(`INSERT INTO finnor_os.execution_contracts(id,job_type,protocol_version,retry_safety,descriptor)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT(id) DO NOTHING`, [contract.id, contract.descriptor.jobType,
        contract.descriptor.protocolVersion, contract.descriptor.retrySafety, JSON.stringify(contract.descriptor)]);
    }
    await client.query("INSERT INTO finnor_os.execution_contract_sets(id,descriptor) VALUES($1,$2) ON CONFLICT DO NOTHING", [contractSetId, JSON.stringify(descriptor)]);
    for (const id of contractIds) await client.query("INSERT INTO finnor_os.execution_contract_set_members(set_id,contract_id) VALUES($1,$2) ON CONFLICT DO NOTHING", [contractSetId, id]);
    await client.query(`INSERT INTO finnor_os.execution_artifacts(digest,release_sha,manifest,install_receipt,conformance_receipt)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [input.artifact.digest, input.artifact.releaseSha,
      JSON.stringify(input.artifact.manifest), JSON.stringify(input.artifact.installReceipt), JSON.stringify(input.conformanceReceipt)]);
    for (const id of contractIds) await client.query(`INSERT INTO finnor_os.execution_artifact_contracts
      (artifact_digest,contract_id,capabilities,receipt_digest) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
    [input.artifact.digest, id, [...new Set(input.conformanceReceipt.capabilities.filter(c => c.contractId === id).map(c => c.capability))], executionDigest(input.conformanceReceipt)]);
    await client.query("COMMIT");
    return { artifactDigest: input.artifact.digest, contractSetId };
  } catch (error) { await client.query("ROLLBACK"); throw error; }
}

/** The launch controller binds an actual child process to the verified checkout.
 * This does not read or expose any credential value from that process. */
export interface ExecutionRuntimeBinding {
  artifact: InstalledExecutionArtifact;
  instanceId: string;
  processId: number;
  expiresAt: Date;
}
async function verifiedExecutionLaunch(input: ExecutionRuntimeBinding, transport?: {
  root: string; sourceRevision: string; path: string; digest: string;
}): Promise<Record<string, unknown>> {
  const verified = verifiedArtifacts.get(input.artifact);
  if (!verified || executionDigest(input.artifact) !== verified.immutableDigest || !Number.isInteger(input.processId) || input.processId < 1
    || !/^[A-Za-z0-9:_-]{1,512}$/.test(input.instanceId) || !(input.expiresAt.getTime() > Date.now())) throw new Error("EXECUTION_LAUNCH_NOT_VERIFIED");
  const currentArtifact = await verifyInstalledExecutionArtifact({ root: verified.root,
    releaseSha: input.artifact.releaseSha, installationReceipt: input.artifact.installReceipt });
  if (currentArtifact.digest !== input.artifact.digest) throw new Error("EXECUTION_ARTIFACT_CHANGED_BEFORE_LAUNCH");
  const { readFile, realpath } = await import("node:fs/promises");
  const { relative, resolve, join } = await import("node:path");
  const cwd = await realpath(`/proc/${input.processId}/cwd`);
  const processRoot = relative(verified.root, cwd);
  if (processRoot.startsWith("..") || processRoot.startsWith("/")) throw new Error("EXECUTION_LAUNCH_WRONG_ARTIFACT");
  const environment = (await readFile(`/proc/${input.processId}/environ`, "utf8")).split("\0");
  if (!transport && (!environment.includes(`FINNOR_WORKER_INSTANCE_ID=${input.instanceId}`)
    || !environment.includes(`FINNOR_COMMIT_SHA=${input.artifact.releaseSha}`))) throw new Error("EXECUTION_LAUNCH_IDENTITY_MISMATCH");
  if (!environment.includes(`PGOPTIONS=-c finnor.execution_instance_id=${input.instanceId}`)) {
    throw new Error("EXECUTION_LAUNCH_DATABASE_IDENTITY_MISMATCH");
  }
  if (transport) {
    const startupRoot = environment.find(value => value.startsWith("FINNOR_EXECUTION_ARTIFACT_ROOT="))
      ?.slice("FINNOR_EXECUTION_ARTIFACT_ROOT=".length);
    if (!startupRoot || !environment.includes("FINNOR_EXECUTION_RUNTIME_MODE=api")
      || await realpath(startupRoot) !== verified.root) throw new Error("EXECUTION_PRODUCER_SOURCE_BINDING_MISMATCH");
  }
  const executableDigest = bytesDigest(await readFile(`/proc/${input.processId}/exe`));
  if (executableDigest !== input.artifact.manifest.nodeExecutableDigest) throw new Error("EXECUTION_LAUNCH_RUNTIME_MISMATCH");
  // A Node process in the right directory is not an executing worker. Accept
  // only the real verified worker entrypoint and the installed tsx loader;
  // eval scripts, arbitrary preload modules and wrapper assertions cannot bind.
  const command = (await readFile(`/proc/${input.processId}/cmdline`, "utf8")).split("\0").filter(Boolean);
  const options = environment.find(value => value.startsWith("NODE_OPTIONS="))?.slice("NODE_OPTIONS=".length).trim() ?? "";
  if (options && !options.split(/\s+/).every(option => /^--max-old-space-size=\d+$/.test(option) || option === "--enable-source-maps")) {
    throw new Error("EXECUTION_LAUNCH_UNVERIFIED_NODE_OPTIONS");
  }
  const entrypointName = transport?.path ?? "finnor-os/apps/worker/src/index.ts";
  const entrypoint = await realpath(transport ? join(transport.root, transport.path) : join(verified.root, entrypointName));
  let transportReceipt: Record<string, string> | undefined;
  if (transport) {
    if (transport.path !== "scripts/release/live-work-transition-runtime-child.mjs") throw new Error("EXECUTION_PRODUCER_TRANSPORT_UNQUALIFIED");
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const exec = promisify(execFile);
    const git = async (...args: string[]) => (await exec("git", ["-C", transport.root, ...args], { maxBuffer: 32 * 1024 * 1024 })).stdout.trim();
    if (await git("rev-parse", "HEAD") !== transport.sourceRevision || await git("status", "--porcelain", "--untracked-files=all")) {
      throw new Error("EXECUTION_PRODUCER_TRANSPORT_UNPINNED");
    }
    await git("ls-files", "--error-unmatch", "--", transport.path);
    if (bytesDigest(await readFile(entrypoint)) !== transport.digest) throw new Error("EXECUTION_PRODUCER_TRANSPORT_CHANGED");
    transportReceipt = { sourceRevision: transport.sourceRevision, sourceTree: await git("rev-parse", "HEAD^{tree}"),
      path: transport.path, digest: transport.digest };
  }
  const loader = await realpath(join(verified.root, "finnor-os/node_modules/tsx/dist/loader.mjs"));
  let observedEntry: string | null = null, observedLoader = false;
  for (let index = 1; index < command.length; index++) {
    const argument = command[index]!;
    if (argument === "--import" || argument.startsWith("--import=")) {
      const path = argument === "--import" ? command[++index] : argument.slice("--import=".length);
      if (!path || await realpath(path.startsWith("file:") ? new URL(path) : resolve(cwd, path)) !== loader || observedLoader) {
        throw new Error("EXECUTION_LAUNCH_UNVERIFIED_PRELOAD");
      }
      observedLoader = true;
    } else if (/^--max-old-space-size=\d+$/.test(argument) || argument === "--enable-source-maps" || argument === "--no-warnings") {
      if (observedEntry) throw new Error("EXECUTION_LAUNCH_WRONG_ENTRYPOINT");
    } else {
      if (observedEntry || await realpath(resolve(cwd, argument)) !== entrypoint) throw new Error("EXECUTION_LAUNCH_WRONG_ENTRYPOINT");
      observedEntry = entrypoint;
    }
  }
  if (!observedEntry || !observedLoader
    || bytesDigest(await readFile(entrypoint)) !== (transport?.digest ?? input.artifact.manifest.sourceFiles[entrypointName])) {
    throw new Error("EXECUTION_LAUNCH_WRONG_ENTRYPOINT");
  }
  return { schema: "finnor.execution-launch.v1", artifactDigest: input.artifact.digest,
    instanceId: input.instanceId, processId: input.processId, executableDigest,
    runtimeKind: transport ? "producer" : "worker", ...(transportReceipt ? {
      transport: transportReceipt, startupArtifactDigest: input.artifact.digest, startupMode: "api",
    } : {}),
    commandDigest: bytesDigest(await readFile(`/proc/${input.processId}/cmdline`)),
    entrypoint: entrypointName, loaderDigest: bytesDigest(await readFile(loader)),
    processStartDigest: bytesDigest(await readFile(`/proc/${input.processId}/stat`)),
    workloadClass: environment.find(value => value.startsWith("FINNOR_WORKLOAD_CLASS="))?.slice("FINNOR_WORKLOAD_CLASS=".length) || null,
    relativeCwd: processRoot || ".", verifiedAt: new Date().toISOString() };
}
export async function bindExecutionRuntimeInstance(client: QueryClient, input: ExecutionRuntimeBinding): Promise<void> {
  const launchReceipt = await verifiedExecutionLaunch(input);
  await client.query(`INSERT INTO finnor_os.execution_runtime_instances(instance_id,artifact_digest,launch_receipt,expires_at)
    VALUES($1,$2,$3,$4)`, [input.instanceId, input.artifact.digest, JSON.stringify(launchReceipt), input.expiresAt]);
}

export async function bindExecutionProducerInstance(client: QueryClient, input: ExecutionRuntimeBinding & {
  transport: { root: string; sourceRevision: string; path: string; digest: string };
}): Promise<void> {
  const launchReceipt = await verifiedExecutionLaunch(input, input.transport);
  const admitted = await client.query<{ conformance_receipt: ExecutionConformanceReceipt }>(
    "SELECT conformance_receipt FROM finnor_os.execution_artifacts WHERE digest=$1", [input.artifact.digest]);
  const checker = admitted.rows[0]?.conformance_receipt;
  if (!checker || checker.checkerSourceRevision !== input.transport.sourceRevision
    || checker.checkerSourceTree !== (launchReceipt.transport as Record<string, string>).sourceTree) {
    throw new Error("EXECUTION_PRODUCER_TRANSPORT_NOT_CHECKED");
  }
  await client.query(`INSERT INTO finnor_os.execution_runtime_instances(instance_id,artifact_digest,launch_receipt,expires_at)
    VALUES($1,$2,$3,$4)`, [input.instanceId, input.artifact.digest, JSON.stringify(launchReceipt), input.expiresAt]);
}

export async function adoptLegacyExecutionContracts(client: QueryClient, input: {
  artifactDigest: string;
  contractSetId: string;
  works: readonly { tenantId: string; workId: string }[];
  jobIds: readonly string[];
  acceptanceTraceDigest: string;
}): Promise<void> {
  if (!SHA.test(input.acceptanceTraceDigest)) throw new Error("EXECUTION_ADOPTION_TRACE_REQUIRED");
  const receipt = { schema: "finnor.legacy-execution-adoption.v1", ...input,
    producerProvenance: "historical_producer_unknown", adoptedAt: new Date().toISOString() };
  await client.query("BEGIN");
  try {
    await client.query("SELECT singleton FROM finnor_os.execution_release_policy WHERE singleton FOR UPDATE");
    const coverage = await client.query(`SELECT m.contract_id FROM finnor_os.execution_contract_set_members m
      WHERE m.set_id=$1 AND NOT EXISTS(SELECT 1 FROM finnor_os.execution_artifact_contracts a
        WHERE a.artifact_digest=$2 AND a.contract_id=m.contract_id)`, [input.contractSetId, input.artifactDigest]);
    const admitted = await client.query<{ digest: string; release_sha: string; conformance_receipt: ExecutionConformanceReceipt }>(
      "SELECT digest,release_sha,conformance_receipt FROM finnor_os.execution_artifacts WHERE digest=$1", [input.artifactDigest]);
    if (!admitted.rowCount || coverage.rowCount) throw new Error("EXECUTION_ADOPTION_ARTIFACT_UNSUPPORTED");
    for (const work of input.works) {
      await client.query(`INSERT INTO finnor_os.work_execution_contract_bindings
        (tenant_id,work_id,contract_set_id,provenance,adoption_receipt) VALUES($1,$2,$3,'legacy_adopted',$4)
        ON CONFLICT DO NOTHING`, [work.tenantId, work.workId, input.contractSetId, JSON.stringify(receipt)]);
      const bound = await client.query("SELECT contract_set_id FROM finnor_os.work_execution_contract_bindings WHERE tenant_id=$1 AND work_id=$2", [work.tenantId, work.workId]);
      if (bound.rows[0]?.contract_set_id !== input.contractSetId) throw new Error("EXECUTION_ADOPTION_PARENT_CONFLICT");
    }
    const jobs = await client.query<{ id: string; type: string; protocol_version: number; retry_safety: JobRetrySafety;
      attempts: number; claim_fence: string; execution_contract_id: string | null; execution_contract_set_id: string | null }>(
      "SELECT id,type,protocol_version,retry_safety,attempts,claim_fence,execution_contract_id,execution_contract_set_id FROM finnor_os.jobs WHERE id=ANY($1::uuid[]) FOR UPDATE", [input.jobIds]);
    if (jobs.rowCount !== new Set(input.jobIds).size) throw new Error("EXECUTION_ADOPTION_JOB_MISSING");
    for (const job of jobs.rows) {
      if (job.execution_contract_id) {
        if (job.execution_contract_set_id !== input.contractSetId) throw new Error("EXECUTION_ADOPTION_ROUTE_UNSUPPORTED");
        continue;
      }
      const original = (await client.query<{ id: string; retry_safety: JobRetrySafety; descriptor: ExecutionContractDescriptor }>(
        `SELECT c.id,c.retry_safety,c.descriptor FROM finnor_os.execution_contracts c
          JOIN finnor_os.execution_contract_set_members m ON m.contract_id=c.id
          WHERE m.set_id=$1 AND c.job_type=$2 AND c.protocol_version=$3`, [input.contractSetId, job.type, job.protocol_version])).rows[0];
      if (!original) throw new Error("EXECUTION_ADOPTION_ROUTE_UNSUPPORTED");
      const policyChanged = job.retry_safety !== original.retry_safety;
      const policyEvidenceId = `legacy:first_claim_policy:${job.type}/${job.protocol_version}`;
      const expectedPolicy = { before: "unsafe_legacy", after: original.retry_safety, firstClaim: true, protocolVersion: job.protocol_version };
      if (policyChanged) {
        const history = await client.query("SELECT id FROM finnor_os.job_delivery_attempts WHERE job_id=$1 LIMIT 1", [job.id]);
        if (job.attempts > 0 || Number(job.claim_fence) > 0 || history.rowCount) throw new Error("EXECUTION_ADOPTION_CANNOT_REINTERPRET_CLAIMED_DELIVERY");
        const evidence = admitted.rows[0]!.conformance_receipt?.checks;
        if (job.retry_safety !== "unsafe_legacy" || admitted.rows[0]!.release_sha !== original.descriptor.originalSourceRevision
          || !Array.isArray(evidence) || !evidence.some(check => check.id === policyEvidenceId && check.contractId === original.id
            && check.passed === true && executionCanonicalJson(check.expected) === executionCanonicalJson(expectedPolicy)
            && executionCanonicalJson(check.observed) === executionCanonicalJson(expectedPolicy))) {
          throw new Error("EXECUTION_LEGACY_RETRY_POLICY_UNPROVEN");
        }
      }
      const jobReceipt = { ...receipt, jobId: job.id,
        retryPolicy: { before: job.retry_safety, after: original.retry_safety,
          historicalAcceptance: policyChanged ? "unproven_default_before_first_claim" : "preserved_original_policy",
          priorAttempts: job.attempts, priorClaimFence: job.claim_fence,
          ...(policyChanged ? { firstClaimEvidenceId: policyEvidenceId,
            conformanceReceiptDigest: executionDigest(admitted.rows[0]!.conformance_receipt) } : {}) } };
      const result = await client.query(`UPDATE finnor_os.jobs j SET execution_contract_id=c.id,
        execution_contract_set_id=$2,contract_provenance='legacy_adopted',execution_adoption_receipt=$3
        FROM finnor_os.execution_contracts c JOIN finnor_os.execution_contract_set_members m ON m.contract_id=c.id
        WHERE j.id=$1 AND m.set_id=$2 AND c.job_type=j.type AND c.protocol_version=j.protocol_version
          AND j.execution_contract_id IS NULL RETURNING j.id`, [job.id, input.contractSetId, JSON.stringify(jobReceipt)]);
      if (!result.rowCount) {
        const prior = await client.query("SELECT execution_contract_set_id FROM finnor_os.jobs WHERE id=$1", [job.id]);
        if (prior.rows[0]?.execution_contract_set_id !== input.contractSetId) throw new Error("EXECUTION_ADOPTION_ROUTE_UNSUPPORTED");
      }
    }
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; }
}

// Enumerate durable owners independently of a release caller's cohort list.
// A terminal Work can still owe provider observation; a queued job can already
// own Work even before adoption has materialized original_work_id.
const OPEN_EXECUTION_WORK = `
  SELECT tenant_id,id work_id FROM finnor_os.works WHERE status NOT IN('completed','cancelled')
  UNION SELECT tenant_id,finnor_os.execution_job_work(tenant_id,payload) FROM finnor_os.jobs WHERE status<>'completed'
  UNION SELECT tenant_id,work_id FROM finnor_os.work_event_waits WHERE status='waiting'
  UNION SELECT tenant_id,work_id FROM finnor_os.workforce_assignments WHERE state IN('queued','claimed','running','waiting')
  UNION SELECT tenant_id,work_id FROM finnor_os.workflow_runs WHERE status NOT IN('completed','compensated','cancelled')
  UNION SELECT tenant_id,work_id FROM finnor_os.domain_actions WHERE status NOT IN('completed','rejected','cancelled')
  UNION SELECT a.tenant_id,a.work_id FROM finnor_os.business_effects e JOIN finnor_os.domain_actions a
    ON a.tenant_id=e.tenant_id AND a.id=e.domain_action_id WHERE e.status NOT IN('verified','cancelled','compensated')
  UNION SELECT a.tenant_id,a.work_id FROM finnor_os.external_operations o JOIN finnor_os.domain_actions a
    ON a.tenant_id=o.tenant_id AND a.id=o.domain_action_id WHERE o.execution_state NOT IN('verified','reconciled','compensated')
  UNION SELECT a.tenant_id,a.work_id FROM finnor_os.external_operations o
    JOIN finnor_os.business_effects e ON e.tenant_id=o.tenant_id AND e.id=o.business_effect_id
    JOIN finnor_os.domain_actions a ON a.tenant_id=e.tenant_id AND a.id=e.domain_action_id
    WHERE o.execution_state NOT IN('verified','reconciled','compensated')
  UNION SELECT r.tenant_id,r.work_id FROM finnor_os.integration_operations o
    JOIN finnor_os.workflow_steps s ON s.tenant_id=o.tenant_id AND s.id=o.workflow_step_id
    JOIN finnor_os.workflow_runs r ON r.tenant_id=s.tenant_id AND r.id=s.workflow_run_id
    WHERE o.status IN('running','unknown') OR o.verification_status IN('awaiting_observation','divergent','unknown')
  UNION SELECT a.tenant_id,a.work_id FROM finnor_os.integration_operations o
    JOIN finnor_os.business_effects e ON e.tenant_id=o.tenant_id AND e.id=o.business_effect_id
    JOIN finnor_os.domain_actions a ON a.tenant_id=e.tenant_id AND a.id=e.domain_action_id
    WHERE o.status IN('running','unknown') OR o.verification_status IN('awaiting_observation','divergent','unknown')`;

export async function activateExecutionContractSet(client: QueryClient, input: {
  contractSetId: string;
  producerArtifactDigest: string;
  originalWorkIds: readonly string[];
}): Promise<void> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT singleton FROM finnor_os.execution_release_policy WHERE singleton FOR UPDATE");
    const producer = await client.query(`SELECT a.digest FROM finnor_os.execution_artifacts a
      WHERE a.digest=$2 AND NOT EXISTS(SELECT 1 FROM finnor_os.execution_artifact_retirements r WHERE r.artifact_digest=a.digest)
        AND NOT EXISTS(SELECT 1 FROM finnor_os.execution_contract_set_members m WHERE m.set_id=$1 AND NOT EXISTS(
          SELECT 1 FROM finnor_os.execution_artifact_contracts c WHERE c.artifact_digest=a.digest AND c.contract_id=m.contract_id
            AND ARRAY['produce','result']::text[] <@ c.capabilities))`, [input.contractSetId, input.producerArtifactDigest]);
    if (producer.rowCount !== 1) throw new Error("EXECUTION_RELEASE_PRODUCER_NOT_QUALIFIED");
    const missing = await client.query(`WITH obligation_work AS (${OPEN_EXECUTION_WORK}
      UNION SELECT tenant_id,id FROM finnor_os.works WHERE id=ANY($1::uuid[]))
      SELECT o.work_id AS id FROM obligation_work o WHERE o.work_id IS NOT NULL AND
        NOT EXISTS(SELECT 1 FROM finnor_os.work_execution_contract_bindings b WHERE b.tenant_id=o.tenant_id AND b.work_id=o.work_id)
      UNION SELECT requested.id FROM unnest($1::uuid[]) requested(id)
        WHERE NOT EXISTS(SELECT 1 FROM finnor_os.works w WHERE w.id=requested.id)
      UNION SELECT j.id FROM finnor_os.jobs j WHERE j.execution_contract_id IS NULL AND j.status<>'completed' AND
        (finnor_os.execution_job_work(j.tenant_id,j.payload) IN(SELECT work_id FROM obligation_work)
          OR EXISTS(SELECT 1 FROM finnor_os.execution_contract_set_members m JOIN finnor_os.execution_contracts c
            ON c.id=m.contract_id WHERE m.set_id=$2 AND c.job_type=j.type))`, [input.originalWorkIds, input.contractSetId]);
    if (missing.rowCount) throw new Error("EXECUTION_RELEASE_HAS_UNADOPTED_ORIGINAL_OBLIGATIONS");
    const supported = await client.query(`WITH obligation_work AS (${OPEN_EXECUTION_WORK}), required_contracts AS (
      SELECT contract_id FROM finnor_os.execution_contract_set_members WHERE set_id=$1
      UNION SELECT m.contract_id FROM obligation_work o JOIN finnor_os.work_execution_contract_bindings b
        ON b.tenant_id=o.tenant_id AND b.work_id=o.work_id
        JOIN finnor_os.execution_contract_set_members m ON m.set_id=b.contract_set_id
      UNION SELECT execution_contract_id FROM finnor_os.jobs WHERE status<>'completed' AND execution_contract_id IS NOT NULL
    ) SELECT m.contract_id FROM required_contracts m
      JOIN finnor_os.execution_contracts c ON c.id=m.contract_id
      LEFT JOIN finnor_os.compute_job_type_policies p ON p.job_type=c.job_type
      WHERE EXISTS(SELECT 1 FROM unnest($2::text[]) needed(capability),
        unnest(coalesce(p.allowed_classes,ARRAY[NULL]::text[])) workload(class) WHERE NOT EXISTS(
        SELECT 1 FROM finnor_os.execution_artifact_contracts a JOIN finnor_os.execution_runtime_instances i
          ON i.artifact_digest=a.artifact_digest WHERE a.contract_id=m.contract_id
          AND finnor_os.execution_instance_serves(i.instance_id,m.contract_id,needed.capability,workload.class)))`,
    [input.contractSetId, [...EXECUTION_WORKER_CAPABILITIES]]);
    if (supported.rowCount) throw new Error("EXECUTION_RELEASE_HAS_UNSUPPORTED_CONTRACTS");
    await client.query(`UPDATE finnor_os.execution_release_policy SET intake_set_id=$1,producer_artifact_digest=$2,require_adopted_jobs=true,
      updated_at=clock_timestamp() WHERE singleton`, [input.contractSetId, input.producerArtifactDigest]);
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; }
}

export async function readWorkExecutionContractSet(client: QueryClient, tenantId: string, workId: string): Promise<{
  contractSetId: string; provenance: "accepted" | "legacy_adopted";
} | null> {
  return (await client.query<{ contractSetId: string; provenance: "accepted" | "legacy_adopted" }>(
    `SELECT contract_set_id AS "contractSetId",provenance FROM finnor_os.work_execution_contract_bindings
      WHERE tenant_id=$1 AND work_id=$2`, [tenantId, workId])).rows[0] ?? null;
}

export interface ExecutionRetirementBlocker { contractId: string; kind: string; originalId: string }
export async function executionContractRetirementBlockers(client: QueryClient, artifactDigest: string): Promise<ExecutionRetirementBlocker[]> {
  const result = await client.query<ExecutionRetirementBlocker>(`
    WITH sole_contracts AS (
      SELECT a.contract_id FROM finnor_os.execution_artifact_contracts a
        JOIN finnor_os.execution_contracts c ON c.id=a.contract_id
        LEFT JOIN finnor_os.compute_job_type_policies p ON p.job_type=c.job_type WHERE a.artifact_digest=$1
        AND EXISTS(SELECT 1 FROM unnest($2::text[]) needed(capability),
          unnest(coalesce(p.allowed_classes,ARRAY[NULL]::text[])) workload(class) WHERE NOT EXISTS(
          SELECT 1 FROM finnor_os.execution_artifact_contracts other JOIN finnor_os.execution_runtime_instances i
            ON i.artifact_digest=other.artifact_digest WHERE other.contract_id=a.contract_id AND other.artifact_digest<>$1
            AND finnor_os.execution_instance_serves(i.instance_id,a.contract_id,needed.capability,workload.class)))
    ), bound_work AS (
      SELECT b.tenant_id,b.work_id,m.contract_id FROM finnor_os.work_execution_contract_bindings b
        JOIN finnor_os.execution_contract_set_members m ON m.set_id=b.contract_set_id
        JOIN sole_contracts c ON c.contract_id=m.contract_id
    )
    SELECT j.execution_contract_id AS "contractId",'job'::text kind,j.id::text AS "originalId"
      FROM finnor_os.jobs j JOIN sole_contracts c ON c.contract_id=j.execution_contract_id WHERE j.status<>'completed'
    UNION SELECT b.contract_id,'work',w.id::text FROM bound_work b JOIN finnor_os.works w ON w.tenant_id=b.tenant_id AND w.id=b.work_id
      WHERE w.status NOT IN('completed','cancelled')
    UNION SELECT b.contract_id,'wait',w.id::text FROM bound_work b JOIN finnor_os.work_event_waits w
      ON w.tenant_id=b.tenant_id AND w.work_id=b.work_id WHERE w.status='waiting'
    UNION SELECT b.contract_id,'workflow',r.id::text FROM bound_work b JOIN finnor_os.workflow_runs r
      ON r.tenant_id=b.tenant_id AND r.work_id=b.work_id WHERE r.status NOT IN('completed','compensated','cancelled')
    UNION SELECT b.contract_id,'workforce_assignment',a.id::text FROM bound_work b JOIN finnor_os.workforce_assignments a
      ON a.tenant_id=b.tenant_id AND a.work_id=b.work_id WHERE a.state IN('queued','claimed','running','waiting')
    UNION SELECT b.contract_id,'effect',e.id::text FROM bound_work b JOIN finnor_os.domain_actions a
      ON a.tenant_id=b.tenant_id AND a.work_id=b.work_id JOIN finnor_os.business_effects e ON e.tenant_id=a.tenant_id AND e.domain_action_id=a.id
      WHERE e.status NOT IN('verified','cancelled','compensated')
    UNION SELECT b.contract_id,'external_operation',o.id::text FROM bound_work b JOIN finnor_os.domain_actions a
      ON a.tenant_id=b.tenant_id AND a.work_id=b.work_id JOIN finnor_os.external_operations o ON o.tenant_id=a.tenant_id AND o.domain_action_id=a.id
      WHERE o.execution_state NOT IN('verified','reconciled','compensated')
    UNION SELECT b.contract_id,'external_operation',o.id::text FROM bound_work b JOIN finnor_os.domain_actions a
      ON a.tenant_id=b.tenant_id AND a.work_id=b.work_id JOIN finnor_os.business_effects e ON e.tenant_id=a.tenant_id AND e.domain_action_id=a.id
      JOIN finnor_os.external_operations o ON o.tenant_id=e.tenant_id AND o.business_effect_id=e.id
      WHERE o.execution_state NOT IN('verified','reconciled','compensated')
    UNION SELECT b.contract_id,'integration_operation',o.id::text FROM bound_work b JOIN finnor_os.workflow_runs r
      ON r.tenant_id=b.tenant_id AND r.work_id=b.work_id JOIN finnor_os.workflow_steps s ON s.tenant_id=r.tenant_id AND s.workflow_run_id=r.id
      JOIN finnor_os.integration_operations o ON o.tenant_id=s.tenant_id AND o.workflow_step_id=s.id
      WHERE o.status IN('running','unknown') OR o.verification_status IN('awaiting_observation','divergent','unknown')
    UNION SELECT m.contract_id,'producer_admission',p.intake_set_id FROM finnor_os.execution_release_policy p
      JOIN finnor_os.execution_contract_set_members m ON m.set_id=p.intake_set_id WHERE p.producer_artifact_digest=$1
    ORDER BY 1,2,3`, [artifactDigest, [...EXECUTION_WORKER_CAPABILITIES]]);
  return result.rows;
}
export async function assertExecutionArtifactRetirable(client: QueryClient, artifactDigest: string): Promise<void> {
  if ((await executionContractRetirementBlockers(client, artifactDigest)).length) throw new Error("EXECUTION_RETIREMENT_STRANDS_ORIGINAL_OBLIGATIONS");
}
export async function retireExecutionArtifact(client: QueryClient, artifactDigest: string, receipt: Record<string, unknown>): Promise<void> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT singleton FROM finnor_os.execution_release_policy WHERE singleton FOR UPDATE");
    await assertExecutionArtifactRetirable(client, artifactDigest);
    await client.query("INSERT INTO finnor_os.execution_artifact_retirements(artifact_digest,receipt) VALUES($1,$2)", [artifactDigest, JSON.stringify(receipt)]);
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; }
}
