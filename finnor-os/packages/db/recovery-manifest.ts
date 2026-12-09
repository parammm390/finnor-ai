/** A selected, externally trusted recovery manifest authenticates the complete
 * source bundle. Its signature is not a readiness receipt or traffic permit.
 * Independent restored-state, identity, secret, witness and dispatch-owner checks
 * must still succeed through their actual owners before admitting traffic. */
import { createHash, createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import { verifyDatabaseDump, type ExactDatabaseDump, type RecoveryPoint } from "./backup";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
const HEX = /^[a-f0-9]{64}$/;
const DOMAIN = "finnor.recovery.signed-manifest.v1\0";
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const fail = (message: string): never => { throw new Error("RECOVERY_BUNDLE_INVALID: " + message); };
const text = (value: unknown, label: string): string => typeof value === "string" && value.length > 0 && value.length <= 8192 ? value : fail(label);
const hash = (value: unknown, label: string): string => typeof value === "string" && HEX.test(value) ? value : fail(label);
const count = (value: unknown, label: string): number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : fail(label);
const object = (value: unknown, label: string): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : fail(label);

/** Locale-independent key order, no implicit toJSON, sparse arrays, undefined,
 * non-finite numbers, inherited properties or non-JSON prototypes. */
export function canonicalRecoveryManifest(value: unknown): string {
  let nodes = 0;
  function encode(item: unknown, depth: number): string {
    if (++nodes > 1_000_000 || depth > 64) return fail("canonical JSON complexity limit");
    if (item === null || typeof item === "string" || typeof item === "boolean") return JSON.stringify(item);
    if (typeof item === "number" && Number.isFinite(item)) return JSON.stringify(item);
    if (Array.isArray(item)) {
      if (Object.getPrototypeOf(item) !== Array.prototype || Object.getOwnPropertySymbols(item).length
        || Object.getOwnPropertyNames(item).some(key => key !== "length" && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= item.length))) return fail("non-JSON canonical array");
      const values = [];
      for (let i = 0; i < item.length; i++) {
        const property = Object.getOwnPropertyDescriptor(item, i);
        if (!property) return fail("sparse canonical array");
        if (!Object.hasOwn(property, "value")) return fail("accessor canonical array");
        values.push(encode(property.value, depth + 1));
      }
      return "[" + values.join(",") + "]";
    }
    if (item && typeof item === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(item))) {
      if (Object.getOwnPropertySymbols(item).length) return fail("symbol canonical property");
      const fields = [];
      for (const key of Object.keys(item).sort()) {
        const property = Object.getOwnPropertyDescriptor(item, key)!;
        if (!Object.hasOwn(property, "value")) return fail("accessor canonical property");
        fields.push(JSON.stringify(key) + ":" + encode(property.value, depth + 1));
      }
      return "{" + fields.join(",") + "}";
    }
    return fail("non-JSON canonical value");
  }
  return encode(value, 0);
}

export const recoveryManifestDigest = (value: unknown): string => sha(canonicalRecoveryManifest(value));

export interface RecoveryImageDescriptor {
  schema: string;
  postgresVersion: string;
  platform: string;
  architecture: string;
  postgresBinarySha256: string;
  databaseDumpSha256: string;
  directories: Array<{ path: string; mode: number }>;
  files: Array<{ path: string; bytes: number; sha256: string; mode: number }>;
  totalBytes: number;
}

export interface ProtectedReceiptSource {
  schema: string;
  checkpoint: { sequence: number; checkpointDigest: string | null; [key: string]: unknown };
  policyDigest: string;
  releaseDigest: string;
  references: Array<{ id: string; contentDigest: string; receipt: unknown }>;
  files: Array<{ path: string; sha256: string; sizeBytes: number }>;
  secretReferences: string[];
  witnessMustSurviveIndependently: boolean;
  [key: string]: unknown;
}

export interface SecretVersionReference { name: string; secretId: string; versionId: string }
export interface RecoveryIdentitySource {
  provider: string;
  revision: string;
  /** Application-scoped inventory. Every active database user must be present,
   * and every supplied identity must match an actual database user mapping. */
  identities: Array<{ id: string; tenantId: string; email: string; kind?: string }>;
  configuration: Record<string, Json>;
  secretReferences?: string[];
}
export interface RecoveryBundleSources {
  dump: ExactDatabaseDump;
  preparedImage: RecoveryImageDescriptor | null;
  protectedReceipts: ProtectedReceiptSource;
  receiptFiles: Array<{ path: string; bytes: Uint8Array }>;
  /** Empty for a bundle whose artifact versions all contain database bytea. An
   * external version needs its original storage reference and actual bytes. */
  externalArtifacts: Array<{ tenantId: string; versionId: string; storageRef: string; bytes: Uint8Array }>;
  /** Immutable credential versions only. A new target endpoint/connection string
   * is cutover configuration; do not relabel a different value as the old version. */
  secretVersions: SecretVersionReference[];
  identityProvider: RecoveryIdentitySource;
  dispatchAuthority: { authorityId: string; systemIdentifier: string; retention: "independent-not-restored" };
}

export interface RecoveryArtifactVersion {
  tenantId: string;
  documentId: string;
  versionId: string;
  sha256: string;
  sizeBytes: number;
  storageBackend: "postgres" | "external";
  storageRef: string | null;
}

export interface RecoveryManifest {
  schema: "finnor.recovery.manifest.v1";
  backupId: string;
  release: { commit: string; patchSha256: string };
  recoveryPoint: RecoveryPoint;
  database: { dumpSha256: string; schemaSha256: string; tableInventorySha256: string };
  preparedImage: { manifestSha256: string; totalBytes: number; postgresBinarySha256: string } | null;
  artifactVersions: RecoveryArtifactVersion[];
  protectedReceipts: { manifestSha256: string; checkpointDigest: string | null; referenceCount: number;
    boundWorkEventIds: string[]; files: Array<{ path: string; sha256: string; sizeBytes: number }> };
  managedSecrets: { provider: "aws-secrets-manager"; references: SecretVersionReference[] };
  identityProvider: { provider: string; revision: string; inventorySha256: string; configurationSha256: string };
  dispatchAuthority: RecoveryBundleSources["dispatchAuthority"];
}

export interface SignedRecoveryManifest {
  schema: "finnor.recovery.signed-manifest.v1";
  algorithm: "Ed25519";
  keyId: string;
  manifest: RecoveryManifest;
  signature: string;
}

function unique<T>(items: readonly T[], key: (item: T) => string, label: string): Map<string, T> {
  if (!Array.isArray(items)) return fail(label + " inventory missing");
  const result = new Map<string, T>();
  for (const item of items) { const id = text(key(item), label + " identity"); if (result.has(id)) return fail(label + " duplicate " + id); result.set(id, item); }
  return result;
}
function relativePath(value: string): string {
  text(value, "file path");
  if (value.startsWith("/") || value.includes("\\") || value.includes("\0") || /^[A-Za-z]:/.test(value)
    || value.split("/").some(part => !part || part === "." || part === "..")) return fail("noncanonical source file path");
  return value;
}
function verifyFileInventory(expected: Array<{path:string;sha256:string;sizeBytes:number}>, actual: Array<{path:string;bytes:Uint8Array}>) {
  const files = unique(actual, file => relativePath(file.path), "receipt file");
  const wanted = unique(expected, file => relativePath(file.path), "receipt manifest file");
  if (files.size !== wanted.size) return fail("receipt file inventory differs");
  for (const [path, metadata] of wanted) {
    const supplied = files.get(path);
    if (!(supplied?.bytes instanceof Uint8Array) || supplied.bytes.length !== count(metadata.sizeBytes,"receipt file size")
      || sha(supplied.bytes) !== hash(metadata.sha256,"receipt file checksum")) return fail("receipt file differs: " + path);
  }
}

function artifactClosure(sources: RecoveryBundleSources): RecoveryArtifactVersion[] {
  const versions = unique(sources.dump.tables.document_versions ?? [], row => text(row.id,"artifact version id"), "database artifact version");
  const contents = unique(sources.dump.tables.document_version_contents ?? [], row => text(row.version_id,"artifact content version"), "database artifact contents");
  const external = unique(sources.externalArtifacts, item => item.versionId, "external artifact");
  const result: RecoveryArtifactVersion[] = [];
  if (versions.size !== contents.size) return fail("artifact version/content inventory differs");
  for (const [versionId, version] of versions) {
    const content = contents.get(versionId);
    if (!content || content.tenant_id !== version.tenant_id || content.sha256 !== version.byte_sha256
      || content.size_bytes !== version.size_bytes || content.media_type !== version.media_type) return fail("artifact content metadata differs: " + versionId);
    const expectedHash = hash(version.byte_sha256,"artifact version checksum"), size = Number(version.size_bytes);
    count(size,"artifact version size");
    let bytes: Uint8Array;
    if (content.storage_backend === "postgres") {
      if (content.storage_ref !== null || typeof content.bytes !== "string" || !/^\\x(?:[a-f0-9]{2})*$/.test(content.bytes)) return fail("artifact inline bytes missing: " + versionId);
      if (external.has(versionId)) return fail("external artifact supplied for an inline version");
      bytes = Buffer.from(content.bytes.slice(2),"hex");
    } else if (content.storage_backend === "external") {
      const supplied = external.get(versionId);
      if (content.bytes !== null || !supplied || supplied.tenantId !== version.tenant_id || supplied.storageRef !== content.storage_ref
        || !(supplied.bytes instanceof Uint8Array)) return fail("external artifact exact version missing: " + versionId);
      bytes = supplied.bytes; external.delete(versionId);
    } else return fail("unsupported artifact storage backend");
    if (bytes.length !== size || sha(bytes) !== expectedHash) return fail("artifact version bytes differ: " + versionId);
    result.push({tenantId:text(version.tenant_id,"artifact tenant"),documentId:text(version.document_id,"artifact document"),
      versionId,sha256:expectedHash,sizeBytes:size,storageBackend:content.storage_backend,storageRef:content.storage_ref!});
  }
  if (external.size) return fail("unreferenced external artifact supplied");
  return result.sort((a,b) => a.versionId < b.versionId ? -1 : a.versionId > b.versionId ? 1 : 0);
}

function receiptClosure(sources: RecoveryBundleSources): RecoveryManifest["protectedReceipts"] {
  const receipts = object(sources.protectedReceipts,"protected receipts source") as unknown as ProtectedReceiptSource;
  if (receipts.schema !== "finnor.recovery.receipts.v1" || receipts.witnessMustSurviveIndependently !== true) return fail("protected receipt source/witness binding missing");
  count(receipts.checkpoint?.sequence,"receipt checkpoint sequence");
  if (receipts.checkpoint.sequence === 0 ? receipts.checkpoint.checkpointDigest !== null : !HEX.test(receipts.checkpoint.checkpointDigest ?? "")) return fail("receipt checkpoint digest");
  hash(receipts.policyDigest,"receipt policy binding"); hash(receipts.releaseDigest,"receipt release binding");
  const references = unique(receipts.references, reference => reference.id, "protected receipt reference");
  verifyFileInventory(receipts.files,sources.receiptFiles);
  const fileBytes = new Map(sources.receiptFiles.map(file => [file.path,file.bytes]));
  const journalBytes = fileBytes.get("protected/commitments.jsonl"), headBytes = fileBytes.get("protected/head.json");
  if (!journalBytes || !headBytes) return fail("receipt journal/head files missing");
  let journal: Record<string,unknown>[], head: Record<string,unknown>;
  try {
    const lines = Buffer.from(journalBytes).toString("utf8");
    if (lines.length && !lines.endsWith("\n")) return fail("receipt journal has an uncommitted tail");
    journal = lines.split("\n").filter(Boolean).map(line=>object(JSON.parse(line),"receipt journal entry"));
    head = object(JSON.parse(Buffer.from(headBytes).toString("utf8")),"receipt head");
  } catch { return fail("receipt journal/head is malformed"); }
  if (journal.length !== receipts.checkpoint.sequence || head.sequence !== receipts.checkpoint.sequence
    || head.checkpointDigest !== receipts.checkpoint.checkpointDigest) return fail("receipt journal/head checkpoint differs");
  const committedReceipts = new Set<string>();
  for (let index=0;index<journal.length;index++) {
    const receipt=journal[index]!;
    if (receipt.sequence !== index+1 || receipt.previousCheckpoint !== (index ? journal[index-1]!.checkpointDigest : null)) return fail("receipt journal sequence/chain differs");
    hash(receipt.checkpointDigest,"journal checkpoint"); committedReceipts.add(recoveryManifestDigest(receipt));
  }
  if ((journal.at(-1)?.checkpointDigest??null) !== receipts.checkpoint.checkpointDigest) return fail("receipt final journal checkpoint differs");
  for (const reference of references.values()) {
    hash(reference.contentDigest,"protected content digest"); const receipt = object(reference.receipt,"protected receipt");
    if (receipt.schema !== "finnor.s6.ledger-receipt.v1" || !committedReceipts.has(recoveryManifestDigest(receipt))
      || !Array.isArray(receipt.references) || !receipt.references.some(item=> {
        const bound=object(item,"receipt content reference");return bound.id===reference.id&&bound.contentDigest===reference.contentDigest;
      })) return fail("protected reference lacks its exact committed receipt");
    const bytes = fileBytes.get("content/"+relativePath(text(receipt.contentFile,"protected content file")));
    if (!bytes || sha(bytes)!==hash(receipt.storedDigest,"protected stored content digest")) return fail("protected receipt content is missing or changed");
  }
  const boundWorkEventIds: string[] = [];
  for (const event of sources.dump.tables.work_events ?? []) {
    if (event.event_type !== "recovery_receipts_bound") continue;
    let payload: Record<string,unknown>;
    try { payload = object(JSON.parse(text(event.payload,"Work receipt payload")),"Work receipt payload"); }
    catch { return fail("Work receipt payload is malformed"); }
    if (payload.ledgerCheckpoint !== receipts.checkpoint.checkpointDigest || !Array.isArray(payload.references)) return fail("Work receipt checkpoint is outside supplied protected source");
    const workReferences = unique(payload.references, reference => text(object(reference,"Work receipt reference").id,"Work reference id"),"Work receipt reference");
    for (const [id, item] of workReferences) {
      const record = object(item,"Work receipt reference"), reference = references.get(id);
      if (!reference || record.digest !== reference.contentDigest || record.receiptDigest !== recoveryManifestDigest(reference.receipt)
        || object(reference.receipt,"Work protected receipt").tenantId !== event.tenant_id) return fail("Work receipt reference is absent, changed or crosses tenant: " + id);
    }
    boundWorkEventIds.push(text(event.id,"Work receipt event id"));
  }
  return { manifestSha256: recoveryManifestDigest(receipts), checkpointDigest: receipts.checkpoint.checkpointDigest,
    referenceCount: references.size, boundWorkEventIds: boundWorkEventIds.sort(),
    files: receipts.files.map(file=>({path:file.path,sha256:file.sha256,sizeBytes:file.sizeBytes})).sort((a,b) => a.path < b.path ? -1 : 1) };
}

function describeSources(selection: {backupId:string;release:RecoveryManifest["release"]}, sources: RecoveryBundleSources): RecoveryManifest {
  // Every named source is required, even an explicitly empty external inventory
  // or an absent optional image. No caller-defined registry can omit a gate.
  const required = ["dump","preparedImage","protectedReceipts","receiptFiles","externalArtifacts","secretVersions","identityProvider","dispatchAuthority"].sort();
  if (Object.keys(object(sources,"recovery sources")).sort().join("\0") !== required.join("\0")) return fail("exact recovery source set required");
  text(selection.backupId,"selected backup identity");
  if (!/^[a-f0-9]{40}$/.test(selection.release.commit)) return fail("release commit identity");
  hash(selection.release.patchSha256,"measured patch identity");
  verifyDatabaseDump(sources.dump);
  const artifacts = artifactClosure(sources), receipts = receiptClosure(sources);
  const secrets = unique(sources.secretVersions, secret => secret.name,"managed secret");
  for (const secret of secrets.values()) {
    if (!/^[A-Z][A-Z0-9_]{1,127}$/.test(secret.name)) return fail("managed secret environment name");
    text(secret.secretId,"managed secret identity"); text(secret.versionId,"managed secret immutable version");
    if (/^(AWSCURRENT|AWSPREVIOUS|latest|current)$/i.test(secret.versionId)) return fail("managed secret must select immutable version");
  }
  const identity = object(sources.identityProvider,"identity provider source") as unknown as RecoveryIdentitySource;
  text(identity.provider,"identity provider owner"); text(identity.revision,"identity inventory revision"); object(identity.configuration,"identity configuration");
  for (const requiredSecret of [...sources.protectedReceipts.secretReferences,...(identity.secretReferences ?? [])]) {
    if (!secrets.has(requiredSecret)) return fail("required managed secret version missing: " + requiredSecret);
  }
  const users = unique(sources.dump.tables.users ?? [],user=>text(user.id,"database user id"),"database user");
  const identities = unique(identity.identities,user=>user.id,"identity provider user");
  const emails = new Set<string>();
  for (const user of identities.values()) {
    const stored = users.get(user.id), email = text(user.email,"identity email").toLowerCase();
    if (emails.has(email) || !stored || stored.tenant_id !== user.tenantId || stored.email?.toLowerCase() !== email) return fail("identity provider/database mapping differs");
    emails.add(email);
  }
  for (const user of users.values()) if (user.status === "active" && !identities.has(user.id!)) return fail("active employee identity absent from source inventory");
  const authority = object(sources.dispatchAuthority,"dispatch authority source") as unknown as RecoveryBundleSources["dispatchAuthority"];
  text(authority.authorityId,"independent authority identity"); text(authority.systemIdentifier,"independent authority storage identity");
  if (authority.retention !== "independent-not-restored") return fail("dispatch authority cannot be restored with application data");
  let preparedImage: RecoveryManifest["preparedImage"] = null;
  if (sources.preparedImage !== null) {
    const image = sources.preparedImage;
    if (image.schema !== "finnor.recovery.database-image.v1" || image.databaseDumpSha256 !== sources.dump.sha256) return fail("prepared image names a different recovery point");
    hash(image.postgresBinarySha256,"prepared image engine binding");
    const files = unique(image.files,file=>relativePath(file.path),"image file");
    unique(image.directories,directory=>relativePath(directory.path),"image directory");
    let bytes = 0;
    for (const file of files.values()) { bytes += count(file.bytes,"image file bytes"); hash(file.sha256,"image file digest"); if (file.path === "postmaster.pid") return fail("running cluster image"); }
    if (!Number.isSafeInteger(bytes) || bytes !== image.totalBytes) return fail("image byte inventory differs");
    for (const path of ["PG_VERSION","global/pg_control","postgresql.conf","pg_hba.conf"]) if (!files.has(path)) return fail("image prerequisite missing: " + path);
    preparedImage = {manifestSha256:recoveryManifestDigest(image),totalBytes:bytes,postgresBinarySha256:image.postgresBinarySha256};
  }
  const point=sources.dump.recoveryPoint;
  return {schema:"finnor.recovery.manifest.v1",backupId:selection.backupId,release:{commit:selection.release.commit,patchSha256:selection.release.patchSha256},
    recoveryPoint:{snapshot:point.snapshot,capturedAt:point.capturedAt,walLsnObservation:point.walLsnObservation,database:point.database,serverVersion:point.serverVersion},
    database:{dumpSha256:sources.dump.sha256,schemaSha256:sources.dump.schemaSha256,tableInventorySha256:recoveryManifestDigest(sources.dump.tableIntegrity)},
    preparedImage,artifactVersions:artifacts,protectedReceipts:receipts,
    managedSecrets:{provider:"aws-secrets-manager",references:[...secrets.values()].map(secret=>({name:secret.name,secretId:secret.secretId,versionId:secret.versionId})).sort((a,b)=>a.name < b.name ? -1 : 1)},
    identityProvider:{provider:identity.provider,revision:identity.revision,inventorySha256:recoveryManifestDigest(identity.identities),configurationSha256:recoveryManifestDigest({configuration:identity.configuration,secretReferences:identity.secretReferences??[]})},
    dispatchAuthority:{authorityId:authority.authorityId,systemIdentifier:authority.systemIdentifier,retention:authority.retention}};
}

function publicKey(key: KeyObject | string): KeyObject {
  const resolved = typeof key === "string" || key.type === "private" ? createPublicKey(key) : key;
  if (resolved.asymmetricKeyType !== "ed25519" || resolved.type !== "public") return fail("pinned Ed25519 public key required");
  return resolved;
}
const keyId = (key: KeyObject) => sha(key.export({type:"spki",format:"der"}));

export function signRecoveryBundle(selection: {backupId:string;release:RecoveryManifest["release"]}, sources: RecoveryBundleSources,
  privateKey: KeyObject): SignedRecoveryManifest {
  if (privateKey.type !== "private" || privateKey.asymmetricKeyType !== "ed25519") return fail("Ed25519 backup signing key required");
  const manifest = describeSources(selection,sources), canonical = canonicalRecoveryManifest(manifest);
  // Return a detached JSON value so later mutation of an input array cannot
  // silently mutate the signed selection object held by the restore operator.
  return {schema:"finnor.recovery.signed-manifest.v1",algorithm:"Ed25519",keyId:keyId(publicKey(privateKey)),
    manifest:JSON.parse(canonical),signature:sign(null,Buffer.from(DOMAIN+canonical),privateKey).toString("base64")};
}

export function verifyRecoveryBundle(envelope: SignedRecoveryManifest,
  trust: {publicKey:KeyObject|string;expectedBackupId:string;expectedRelease:RecoveryManifest["release"]}, sources: RecoveryBundleSources):
  {manifestSha256:string;dumpSha256:string;artifactVersions:number;receiptReferences:number} {
  const key = publicKey(trust.publicKey);
  text(trust.expectedBackupId,"operator-selected backup identity");
  if (envelope?.schema !== "finnor.recovery.signed-manifest.v1" || envelope.algorithm !== "Ed25519" || envelope.keyId !== keyId(key)
    || typeof envelope.signature !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(envelope.signature)
    || !verify(null,Buffer.from(DOMAIN+canonicalRecoveryManifest(envelope.manifest)),key,Buffer.from(envelope.signature,"base64"))) {
    return fail("manifest signature does not match pinned signer");
  }
  if (envelope.manifest.backupId !== trust.expectedBackupId) return fail("signed backup is not the operator-selected recovery point");
  if (canonicalRecoveryManifest(envelope.manifest.release)!==canonicalRecoveryManifest(trust.expectedRelease)) return fail("replacement build differs from the selected release");
  const observed = describeSources({backupId:trust.expectedBackupId,release:envelope.manifest.release},sources);
  if (canonicalRecoveryManifest(observed) !== canonicalRecoveryManifest(envelope.manifest)) return fail("source bundle differs from signed recovery manifest");
  return {manifestSha256:recoveryManifestDigest(envelope.manifest),dumpSha256:observed.database.dumpSha256,
    artifactVersions:observed.artifactVersions.length,receiptReferences:observed.protectedReceipts.referenceCount};
}
