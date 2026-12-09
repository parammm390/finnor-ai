#!/usr/bin/env node
/** Offline verification of the completed 20-pair recovery evidence.
 *
 * From finnor-os, AFTER the benchmark finishes:
 *   node docs/recovery/verify-evidence.mjs
 *   node docs/recovery/verify-evidence.mjs --evidence docs/recovery/evidence/replayed
 *
 * This uses Node built-ins and the saved artifacts, never production verifier
 * imports, a database, a provider, a browser, or regenerated historical output.
 * Default signature verification uses the public key exported with the evidence:
 * that establishes internal consistency, not independent signer trust. To pin a
 * separately trusted selection, supply ALL four of these options:
 *   --trusted-key <public.pem> --expected-backup-id <id>
 *   --expected-release-commit <commit> --expected-source-sha256 <sha256>
 * The last value selects manifest.release.patchSha256 (the source inventory
 * digest), not recovery-report.json's separate git-diff patchSha256 field.
 */
import { createHash, createPublicKey, verify } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const workspace = resolve(scriptDirectory, "../..");
const checkout = resolve(workspace, "..");
const options = new Map();
const allowed = new Set(["--evidence", "--integrity-root", "--output", "--trusted-key", "--expected-backup-id", "--expected-release-commit", "--expected-source-sha256"]);
for (let index = 2; index < process.argv.length; index += 2) {
  const key = process.argv[index], value = process.argv[index + 1];
  if (key === "--help") {
    console.log("Run after the complete cohort: node docs/recovery/verify-evidence.mjs [--evidence <directory>] [--integrity-root <directory>] [--output <file>]");
    console.log("Optional external selection: --trusted-key <public.pem> --expected-backup-id <id> --expected-release-commit <commit> --expected-source-sha256 <sha256>");
    process.exit(0);
  }
  if (!allowed.has(key) || !value || value.startsWith("--") || options.has(key)) throw Error("Invalid or duplicate checker option: " + key);
  options.set(key, value);
}
const evidence = resolve(options.get("--evidence") ?? join(scriptDirectory, "evidence/replayed"));
const integrityRoot = resolve(options.get("--integrity-root") ?? join(scriptDirectory, "evidence"));
const output = resolve(options.get("--output") ?? join(evidence, "offline-verification.json"));
const selectionFlags = ["--trusted-key", "--expected-backup-id", "--expected-release-commit", "--expected-source-sha256"];
const suppliedSelection = selectionFlags.filter(flag => options.has(flag));
if (suppliedSelection.length && suppliedSelection.length !== selectionFlags.length) throw Error("External trust requires a key AND the complete explicit backup/release selection");

const EXPECTED_PAIRS = 20;
const METHODS = ["logical", "prepared-image"];
const HASH = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const sha256 = value => createHash("sha256").update(value).digest("hex");
const portable = path => relative(checkout, path).split(sep).join("/");
let assertionCount = 0;
function need(condition, message) { assertionCount++; if (!condition) throw Error(message); }
function finite(value, label, minimum = 0) { need(typeof value === "number" && Number.isFinite(value) && value >= minimum, label + " must be a finite number >= " + minimum); return value; }
function integer(value, label, minimum = 0) { finite(value, label, minimum); need(Number.isSafeInteger(value), label + " must be a safe integer"); return value; }
function object(value, label) { need(value !== null && typeof value === "object" && !Array.isArray(value), label + " must be an object"); return value; }
function array(value, label) { need(Array.isArray(value), label + " must be an array"); return value; }
function hash(value, label) { need(typeof value === "string" && HASH.test(value), label + " must be SHA-256 hex"); return value; }
function timestamp(value, label) { need(typeof value === "string" && Number.isFinite(Date.parse(value)), label + " must be a timestamp"); return Date.parse(value); }
function identifier(value, label) { need(typeof value === "string" && UUID.test(value), label + " must be a UUID"); return value; }

// Independent JSON encoder. Parsed evidence has no accessors or custom
// prototypes; reject non-JSON input rather than silently deleting a property.
// Object.keys().sort() uses the same ECMAScript code-unit ordering as the
// published signing format. This is not a generic RFC 8785 implementation.
function canonical(value, ledgerFormat = false) {
  let nodes = 0;
  function encode(item, depth) {
    need(++nodes <= (ledgerFormat ? 100_000 : 1_000_000) && depth <= 64, "Canonical JSON exceeds the published complexity bound");
    if (item === null || typeof item === "string" || typeof item === "boolean") return JSON.stringify(item);
    if (typeof item === "number") { need(Number.isFinite(item), "Non-finite canonical number"); return JSON.stringify(item); }
    if (Array.isArray(item)) {
      need(Object.getPrototypeOf(item) === Array.prototype && Object.getOwnPropertySymbols(item).length === 0, "Non-JSON canonical array");
      need(Object.getOwnPropertyNames(item).every(key => key === "length" || /^(0|[1-9][0-9]*)$/.test(key) && Number(key) < item.length), "Extra canonical array properties");
      const entries = [];
      for (let index = 0; index < item.length; index++) {
        const descriptor = Object.getOwnPropertyDescriptor(item, index);
        need(descriptor && Object.hasOwn(descriptor, "value"), "Sparse or accessor canonical array");
        entries.push(encode(descriptor.value, depth + 1));
      }
      return "[" + entries.join(",") + "]";
    }
    need(item && typeof item === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(item)), "Non-JSON canonical value");
    need(Object.getOwnPropertySymbols(item).length === 0, "Symbol canonical property");
    // The existing S6 receipt protocol uses localeCompare ordering. Recovery
    // manifests use ECMAScript code-unit ordering. Keep those formats distinct.
    return "{" + Object.keys(item).sort(ledgerFormat ? (a, b) => a.localeCompare(b) : undefined).map(key => {
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      need(descriptor && Object.hasOwn(descriptor, "value"), "Accessor canonical property");
      return JSON.stringify(key) + ":" + encode(descriptor.value, depth + 1);
    }).join(",") + "}";
  }
  return encode(value, 0);
}
const digest = value => sha256(canonical(value));
const ledgerCanonical = value => canonical(value, true);
const ledgerDigest = value => sha256(ledgerCanonical(value));
function same(actual, expected, label) { need(canonical(actual) === canonical(expected), label + " differs"); }
function strings(actual, expected, label) { same([...array(actual, label)].sort(), [...expected].sort(), label); }
function unique(values, key, label) { const result = new Map(); for (const value of values) { const id = key(value); need(!result.has(id), label + " has a duplicate identity"); result.set(id, value); } return result; }
function near(actual, expected, label) { finite(actual, label); need(Math.abs(actual - expected) <= Math.max(1, Math.abs(expected)) * 1e-12, label + " differs from the recomputed value"); }

const inputFiles = new Map();
let outputConflictsWithInput = false;
async function bytes(path) {
  const full = resolve(path);
  if (full === output) { outputConflictsWithInput = true; throw Error("The output cannot overwrite an input artifact"); }
  const value = await readFile(full);
  const observed = sha256(value), previous = inputFiles.get(full);
  if (previous) need(previous.sha256 === observed, "Input changed while checking: " + portable(full));
  inputFiles.set(full, { path: portable(full), sha256: observed, bytes: value.length });
  return value;
}
async function json(path) { return JSON.parse((await bytes(path)).toString("utf8")); }
async function sourcePath(base, path) {
  need(typeof path === "string" && path.length > 0 && !isAbsolute(path) && !path.includes("\\") && !path.split("/").some(part => part === ".." || part === ""), "Unsafe source inventory path");
  const full = resolve(base, path), resolved = await realpath(full), root = await realpath(base);
  need(resolved.startsWith(root + sep), "Source inventory escapes its checkout");
  return full;
}
async function verifySourceFiles(base, files, label) {
  unique(array(files, label), file => file.path, label);
  for (const file of files) need(sha256(await bytes(await sourcePath(base, file.path))) === hash(file.sha256, label + " digest"), label + " content mismatch: " + file.path);
  return files.length;
}

const began = performance.now();
const result = {
  schema: "finnor.recovery.offline-evidence-verification.v1", status: "RUNNING", startedAt: new Date().toISOString(),
  evidenceDirectory: portable(evidence), node: process.version,
  qualification: "OFFLINE_SIGNATURE_DIGEST_SOURCE_AND_RECORDED_EXECUTION_CONSISTENCY_NOT_A_LIVE_RECOVERY_RERUN",
  checks: {},
  limitations: [
    "The default bundled public key establishes signature consistency, not an independently anchored signer or operator-selected backup. External trust requires the complete caller-supplied key and selection options.",
    "Runtime/readiness, timing, fault, and test reports are not signed by the recovery manifest. Matching their hashes and fields does not independently attest physical SIGQUIT, HTTP requests, provider truth, process liveness, database role privileges, or untampered report provenance.",
    "The retained original logical dump and public receipt evidence support offline byte, table, signature and ordinary-content verification. They do not include the prepared PostgreSQL image, private signing/decryption credentials or original browser download bytes. This checker does not perform a database restore, enforce SQL constraints, decrypt sealed contents, or repeat the browser downloads.",
    "The signed database digest authenticates the parsed catalog, exact PostgreSQL-text rows, sequence watermarks and backup metadata. The gzip container hash is checked against the unsigned retention record; the signature does not independently authenticate its compression or whitespace serialization. The four receipt file hashes are bound directly by the signed manifest.",
    "The saved witness response can be signature-checked at its historical checkpoint. This does not contact the witness, establish its current availability or monotonic state, prove independent deployment, or renew the time-limited fixture ledger release. Receipt release validity is checked for the recorded rehearsal period, not asserted at the time this checker runs.",
    "Source inventory hashes cover the recorded source/configuration paths, not every installed dependency binary. Frontend artifact digests are cross-checked between reports, not regenerated from an exported production artifact here.",
    "Resource checks establish recorded PostgreSQL configuration and process cardinality parity. They do not establish reserved CPU/RAM quotas, cache parity, a hosted platform resource profile, a production SLO, or external-provider recovery guarantees.",
    "The 16/42 regressions and focused compiler results are checked against their saved cases and current source hashes; their executions are not rerun. Focused root diagnostics do not imply a full-repository TypeScript pass.",
  ],
};

function checkReceipts(receipts, manifest, label) {
  need(receipts.status === "PASS" && receipts.sealedContentVerified === true && receipts.independentWitnessVerified === true, label + " native receipt/witness verification did not pass");
  need(receipts.exactReceipts === manifest.protectedReceipts.referenceCount && receipts.checkpoint === manifest.protectedReceipts.checkpointDigest, label + " receipt closure differs from the signed point");
}
// Browser response listeners remain attached while the live stack awaits
// admission. The saved browser sidecar precedes VERIFIED, so its response list
// is an ordered prefix; all other fields are immutable at that boundary.
function checkEarlierBrowser(earlier, later, label) {
  const before = object(earlier, label + " earlier browser"), after = object(later, label + " later browser");
  const earlierResponses = array(before.productResponses, label + " earlier responses");
  const laterResponses = array(after.productResponses, label + " later responses");
  need(earlierResponses.length <= laterResponses.length, label + " response observations shrank");
  same(earlierResponses, laterResponses.slice(0, earlierResponses.length), label + " response observation prefix");
  const stableBefore = { ...before }, stableAfter = { ...after };
  delete stableBefore.productResponses; delete stableAfter.productResponses;
  same(stableBefore, stableAfter, label + " stable browser evidence");
}
function checkWorkerSet(workers, pendingJobs, classes, label, minimumLiveChecks) {
  need(workers.status === "PASS", label + " workers did not pass");
  same(workers.classes, pendingJobs, label + " original pending job identities");
  strings(workers.classes.map(job => job.workloadClass), classes, label + " configured classes");
  const runtimes = array(workers.runtimes, label + " worker runtimes"); need(runtimes.length === classes.length, label + " runtime count differs");
  const byClass = unique(runtimes, runtime => runtime.workloadClass, label + " classes");
  unique(runtimes, runtime => integer(runtime.processId, label + " process ID", 1), label + " distinct worker PIDs");
  for (const job of pendingJobs) {
    const runtime = byClass.get(job.workloadClass); need(runtime && runtime.jobId === job.id && runtime.jobType === job.type, label + " worker/job binding differs");
    need(runtime.workerId === `recovery:${job.workloadClass}:${runtime.processId}`, label + " worker identity differs");
    need(runtime.secretProvider?.provider === "aws-secrets-manager" && runtime.secretProvider.loaded === true && runtime.inheritedMappedValuesAbsent === true, label + " fresh managed-secret bootstrap did not pass");
    timestamp(runtime.secretProvider.loadedAt, label + " secret bootstrap time");
    same(runtime.databaseIdentity, { role: "finnor_worker", database: "finnor" }, label + " actual database identity");
    need(runtime.dispatchMode === "ONE_EXACT_EXISTING_HANDLER_THEN_HELD_FOR_LIVE_PROBES", label + " dispatch qualification differs");
  }
  const live = array(workers.liveChecks, label + " live checks"); need(live.length >= minimumLiveChecks, label + " lacks required live probes");
  let prior = 0;
  for (const check of live) {
    const at = timestamp(check.checkedAt, label + " live probe time"); need(at >= prior, label + " live probes are out of order"); prior = at;
    const processes = unique(array(check.processes, label + " probed processes"), process => process.workloadClass, label + " probed classes");
    need(processes.size === classes.length, label + " live probe omits a class");
    for (const job of pendingJobs) {
      const observation = processes.get(job.workloadClass), runtime = byClass.get(job.workloadClass);
      need(observation && observation.processId === runtime.processId && observation.jobId === job.id && observation.jobStatus === "completed", label + " live probe identity/status differs");
      need(observation.ownershipEpoch === "2", label + " does not report the activated replacement epoch");
      timestamp(observation.checkedAt, label + " individual live probe time");
    }
  }
  return byClass;
}
function checkEmployee(runtime, manifest, report, label) {
  need(runtime.status === "PASS" && runtime.nodeEnvironment === "production", label + " is not a passed production-mode runtime");
  need(runtime.secrets?.provider === "aws-secrets-manager" && runtime.secrets.loaded === true, label + " runtime secret bootstrap did not pass");
  const employee = object(runtime.employee, label + " employee journey"); need(employee.status === "PASS" && employee.independentIdentityProvider === true, label + " employee journey did not pass");
  const required = ["original-pre-loss-session-survived", "incorrect-password-denied", "actual-password-sign-in-and-tenant-resolution", "original-employee-conversation-relationship", "authorized-original-Work-input-identity-and-deadline", "historical-citation-and-current-version-kept-distinct", "same-tenant-unrelated-employee-denied", "two-exact-artifact-byte-hashes", "cross-tenant-artifact-denial", "tampered-signature-denied"];
  for (const check of required) need(employee.checks.includes(check), label + " is missing employee check: " + check);
  const original = object(employee.originalSession, label + " original session"); need(original.status === "PASS", label + " original session did not pass");
  for (const key of ["tokenSha256", "subjectId", "tenantId", "sessionId", "expiresAt"]) need(original[key] === report.identityProvider.originalSession[key], label + " pre-loss session differs: " + key);
  const browser = object(runtime.browser, label + " browser journey");
  need(browser.status === "PASS" && browser.frontendMode === "start" && browser.restoredSessionAfterReload === true, label + " optimized browser journey did not pass");
  for (const flag of ["privateWritableFrontendCopy", "copiedArtifactVerifiedBeforeStart", "commonArtifactUnchangedAfterOperation", "freshFrontendProcess", "freshBrowserContext", "independentIdentityProvider"]) need(browser[flag] === true, label + " is missing browser check: " + flag);
  same(browser.productionBuild, { buildId: report.frontendPreparation.buildId, artifact: report.frontendPreparation.artifact, nodeVersion: report.node }, label + " common frontend identity");
  const downloads = unique(array(browser.downloads, label + " downloads"), download => download.versionId, label + " exact versions");
  need(downloads.size === manifest.artifactVersions.length, label + " download closure differs");
  for (const version of manifest.artifactVersions) {
    const download = downloads.get(version.versionId);
    need(download && download.sha256 === version.sha256 && download.sizeBytes === version.sizeBytes, label + " exact download differs from signed version");
  }
  const responses = array(browser.productResponses, label + " product responses"); need(responses.length > 0, label + " has no browser product response evidence");
  need(responses.every(response => integer(response.status, label + " HTTP status", 100) < 500), label + " recorded product API 5xx");
  need(responses.some(response => response.path.startsWith("/api/centropy/threads?") && response.status === 200), label + " lacks a successful original conversation request");
  finite(runtime.verifiedElapsedMs, label + " runtime verification duration");
}

// backup.ts deliberately commits PostgreSQL wire text, including JSON, bigint,
// numeric, timestamp and bytea fields. Never parse or normalize individual
// values when reconstructing its table digests.
function postgresTableDigest(columns, rows, label) {
  const columnNames = [...columns].sort();
  unique(columns, name => name, label + " column names");
  const encoded = array(rows, label + " rows").map(row => {
    strings(Object.keys(object(row, label + " row")), columnNames, label + " row columns");
    return JSON.stringify(columns.map(column => {
      const value = row[column]; need(value === null || typeof value === "string", label + " contains a non-PostgreSQL-text value"); return value;
    }));
  }).sort();
  const hash = createHash("sha256").update(JSON.stringify(columns)).update("\n");
  for (const row of encoded) hash.update(row).update("\n");
  return hash.digest("hex");
}
function verifyCapturedDatabase(compressed, manifest, report) {
  // This utility qualifies the retained fixture, not arbitrary-size archives.
  const raw = gunzipSync(compressed, { maxOutputLength: 256 * 1024 * 1024 });
  need(compressed.length === report.backup.compressedBytes && raw.length === report.backup.logicalBytes, "Retained logical archive byte counts differ from the original capture");
  const dump = JSON.parse(raw.toString("utf8"));
  need(dump.schemaVersion === 2 && dump.encoding === "postgres-text", "Retained database is not the exact PostgreSQL-text backup format");
  const schemaSha256 = sha256(JSON.stringify(dump.catalog));
  need(schemaSha256 === dump.schemaSha256 && schemaSha256 === manifest.database.schemaSha256, "Retained database catalog digest differs from its signed source");
  const tables = unique(array(dump.catalog.tables, "retained catalog tables"), table => table.name, "retained catalog table names");
  strings(Object.keys(dump.tables), [...tables.keys()], "retained database table closure");
  strings(Object.keys(dump.tableIntegrity), [...tables.keys()], "retained table integrity closure");
  const columns = array(dump.catalog.columns, "retained catalog columns");
  need(columns.every(column => tables.has(column.table)), "Retained catalog has a column outside its table closure");
  let verifiedRows = 0;
  for (const table of tables.keys()) {
    const tableColumns = columns.filter(column => column.table === table).map(column => column.name);
    const rows = array(dump.tables[table], "retained table " + table), expected = dump.tableIntegrity[table];
    need(expected.rows === rows.length && expected.sha256 === postgresTableDigest(tableColumns, rows, table), "Retained table byte digest differs: " + table);
    verifiedRows += rows.length;
  }
  const sequences = unique(array(dump.catalog.sequences, "retained catalog sequences"), sequence => sequence.name, "retained catalog sequence names");
  strings(Object.keys(dump.sequences), [...sequences.keys()], "retained sequence watermark closure");
  for (const value of Object.values(dump.sequences)) need(typeof value.lastValue === "string" && /^-?\d+$/.test(value.lastValue) && typeof value.isCalled === "boolean", "Retained sequence watermark is invalid");
  // This is the backup owner's ordered JSON format, not canonicalRecoveryManifest.
  const dumpSha256 = sha256(JSON.stringify({ schemaVersion: dump.schemaVersion, encoding: dump.encoding, generatedAt: dump.generatedAt,
    recoveryPoint: dump.recoveryPoint, schemaSha256: dump.schemaSha256, tableIntegrity: dump.tableIntegrity, sequences: dump.sequences }));
  need(dumpSha256 === dump.sha256 && dumpSha256 === manifest.database.dumpSha256, "Retained database manifest digest differs from the signed recovery point");
  same(dump.recoveryPoint, manifest.recoveryPoint, "retained exact recovery point");
  same(dump.tableIntegrity, report.reconciliation.tableIntegrity, "retained data/report reconciliation");
  need(tables.size === report.reconciliation.allTables && verifiedRows === report.reconciliation.allRows, "Retained row/table totals differ from recorded reconciliation");
  need(digest(dump.tableIntegrity) === manifest.database.tableInventorySha256, "Retained table inventory differs from the signed manifest");

  const users = unique(dump.tables.users, user => user.id, "retained application identities");
  const identities = unique(report.identityProvider.identities, identity => identity.id, "signed identity-provider inventory");
  const emails = new Set();
  for (const identity of identities.values()) {
    const stored = users.get(identity.id), email = identity.email.toLowerCase();
    need(stored && stored.tenant_id === identity.tenantId && stored.email.toLowerCase() === email && !emails.has(email), "Retained database identity differs from the independently owned identity inventory"); emails.add(email);
  }
  for (const user of users.values()) need(user.status !== "active" || identities.has(user.id), "Active retained employee is absent from the signed identity-provider closure");
  const acknowledged = report.reconciliation.acknowledgedThroughCut;
  const work = unique(dump.tables.works, row => row.id, "retained Work identities").get(acknowledged.work.id);
  const input = unique(dump.tables.work_inputs, row => row.id, "retained Work inputs").get(acknowledged.work.workInputId);
  need(work && input && input.work_id === work.id && input.instruction_id === acknowledged.work.instructionId && input.tenant_id === work.tenant_id && input.created_by === work.created_by, "Acknowledged Work/input/instruction differs from the retained point");
  need(JSON.parse(work.authority_context).deadlineAt === acknowledged.work.deadlineAt && work.created_by === report.identityProvider.originalSession.subjectId && work.tenant_id === report.identityProvider.originalSession.tenantId, "Retained Work deadline or original employee binding differs");
  const jobs = unique(dump.tables.jobs, row => row.id, "retained job identities");
  for (const pending of acknowledged.pendingJobs) {
    const job = jobs.get(pending.id);
    need(job && job.type === pending.type && job.workload_class === pending.workloadClass && job.status === "queued", "Acknowledged pending job differs from the retained point");
    if (pending.type !== "release_probe") {
      const payload = JSON.parse(job.payload);
      need(payload.tenantId === work.tenant_id && payload.workId === work.id && payload.originalDeadline === acknowledged.work.deadlineAt, "Retained job lost its original Work obligation");
    }
  }
  for (const mutation of report.reconciliation.acknowledgedAfterCut) need(mutation.table === "users" && mutation.field === "display_name" && users.has(mutation.id) && users.get(mutation.id).display_name !== mutation.value, "Post-cut acknowledged mutation was silently included in the selected point");

  const versions = unique(array(dump.tables.document_versions, "retained document versions"), row => row.id, "retained document version IDs");
  const contents = unique(array(dump.tables.document_version_contents, "retained artifact contents"), row => row.version_id, "retained artifact content IDs");
  strings([...versions.keys()], [...contents.keys()], "retained artifact content closure");
  const closure = []; let artifactBytes = 0;
  for (const [versionId, version] of versions) {
    const content = contents.get(versionId);
    for (const [left, right] of [["tenant_id", "tenant_id"], ["sha256", "byte_sha256"], ["size_bytes", "size_bytes"], ["media_type", "media_type"]]) need(content[left] === version[right], "Retained artifact metadata differs: " + versionId);
    need(content.storage_backend === "postgres" && content.storage_ref === null && typeof content.bytes === "string" && /^\\x(?:[a-f0-9]{2})*$/.test(content.bytes), "This retained fixture requires exact inline artifact bytes");
    const value = Buffer.from(content.bytes.slice(2), "hex"), sizeBytes = integer(Number(version.size_bytes), "retained artifact size");
    need(value.length === sizeBytes && sha256(value) === hash(version.byte_sha256, "retained artifact digest"), "Retained original artifact bytes differ: " + versionId);
    artifactBytes += value.length;
    closure.push({ tenantId: version.tenant_id, documentId: version.document_id, versionId, sha256: version.byte_sha256, sizeBytes, storageBackend: "postgres", storageRef: null });
  }
  same(closure.sort((a, b) => a.versionId < b.versionId ? -1 : a.versionId > b.versionId ? 1 : 0), manifest.artifactVersions, "actual retained artifact byte closure");
  result.checks.retainedDatabase = { dumpSha256, schemaSha256, compressedBytes: compressed.length, logicalBytes: raw.length,
    verifiedTables: tables.size, verifiedRows, verifiedSequences: sequences.size, artifactVersions: closure.length, verifiedInlineArtifactBytes: artifactBytes,
    gzipTransportSha256: sha256(compressed), gzipTransportBinding: "UNSIGNED_RETENTION_RECORD",
    qualification: "SIGNED_LOGICAL_CONTENT_REHASHED_RECORDED_GZIP_TRANSPORT_CHECKED_NO_NEW_RESTORE_OR_BROWSER_DOWNLOAD" };
  return dump;
}
function verifyLedgerSignature(value, publicKey, label) {
  const signed = object(value, label), { signature, ...body } = signed;
  need(typeof signature === "string" && /^[A-Za-z0-9+/]{86}==$/.test(signature), label + " signature encoding is invalid");
  const key = createPublicKey(publicKey);
  need(key.type === "public" && key.asymmetricKeyType === "ed25519", label + " requires an Ed25519 public key");
  need(verify(null, Buffer.from(ledgerCanonical(body), "utf8"), key, Buffer.from(signature, "base64")), label + " signature is invalid");
  return body;
}
async function checkRetainedSources(manifest, report) {
  const directory = join(evidence, "source-evidence"), retention = await json(join(directory, "retention.json"));
  need(retention.schema === "finnor.recovery.retained-source-evidence.v1" && retention.status === "COPIED_EXISTING_CHECKPOINT_BYTES", "Original checkpoint retention record is missing");
  need(retention.sourceCommit === report.revision && retention.dumpSha256 === manifest.database.dumpSha256 && retention.checkpointCapturedAt === manifest.recoveryPoint.capturedAt && retention.receiptCheckpointDigest === manifest.protectedReceipts.checkpointDigest, "Retained sources select a different original recovery point");
  const retainedAt = timestamp(retention.retainedAt, "source retention time");
  need(retainedAt >= timestamp(manifest.recoveryPoint.capturedAt, "retained point time") && retainedAt <= timestamp(report.finishedAt, "cohort finish"), "Source retention time falls outside the recorded capture/cohort interval");
  integer(retention.completedPairsAtRetention, "completed pairs at retention", 1); need(retention.completedPairsAtRetention <= EXPECTED_PAIRS, "Source retention pair count exceeds the cohort");
  const inventory = unique(array(retention.files, "retained source files"), file => file.path, "retained source paths");
  const receiptFiles = unique(array(manifest.protectedReceipts.files, "signed receipt files"), file => file.path, "signed receipt paths");
  const ledgerSourceNames = ["ledger.ts", "ledger-server.mts", "protocol.ts", "request-verifier.ts", "adapter-contract.ts"];
  const nativeNames = ["fs-ext.js", "build/Release/fs_ext.node", "package.json"];
  const dependencyPrefix = "receipt-verifier-dependencies/fs-ext/";
  need(receiptFiles.size === 4, "Expected the exact original four-file receipt fixture");
  strings([...inventory.keys()], ["database.json.gz", "public-receipt-context.json", ...[...receiptFiles.keys()].map(path => "receipts/" + path),
    ...nativeNames.map(name => dependencyPrefix + name), dependencyPrefix + "LICENSE.txt"], "retained source inventory closure");
  const retained = new Map();
  for (const [path, metadata] of inventory) {
    const value = await bytes(await sourcePath(directory, path));
    need(value.length === metadata.bytes && sha256(value) === hash(metadata.sha256, "retained source file digest"), "Retained source transport digest differs: " + path);
    retained.set(path, value);
  }
  for (const [path, metadata] of receiptFiles) {
    need(/^(protected|content)\/[A-Za-z0-9._-]+$/.test(path), "Unsafe signed receipt file path");
    const value = retained.get("receipts/" + path);
    need(value.length === metadata.sizeBytes && sha256(value) === metadata.sha256, "Exact retained receipt bytes differ from the signed manifest: " + path);
  }
  const dump = verifyCapturedDatabase(retained.get("database.json.gz"), manifest, report);
  const receipts = report.reconciliation.receipts, context = JSON.parse(retained.get("public-receipt-context.json").toString("utf8"));
  strings(Object.keys(context), ["policy", "release", "reviewerRoot"], "public receipt context fields");
  const { policy, release, reviewerRoot } = context;
  need(ledgerDigest(policy) === receipts.policyDigest && ledgerDigest(release) === receipts.releaseDigest && sha256(reviewerRoot) === receipts.reviewerPublicKeySha256, "Public receipt context differs from the signed source manifest");
  need(policy.schema === "finnor.s6.ledger-policy.v1" && policy.domain === "DISPOSABLE_TEST_AUTHORITY" && release.schema === "finnor.s6.ledger-release.v2", "Unsupported retained receipt fixture authority");
  const releaseBody = verifyLedgerSignature(release, reviewerRoot, "receipt release");
  need(releaseBody.policyDigest === receipts.policyDigest, "Receipt release names a different policy");
  need(timestamp(releaseBody.validUntil, "receipt release expiration") > timestamp(report.finishedAt, "cohort finish"), "Receipt release was not valid throughout the recorded cohort");
  need(releaseBody.runtime.node === report.node && releaseBody.runtime.nodeAbi === "127" && releaseBody.runtime.platform === "linux" && releaseBody.runtime.arch === "x64", "Receipt release runtime differs from the recorded fixture");
  const releasedSources = unique(array(releaseBody.sourceDigests, "receipt release sources"), source => source.path, "receipt release source paths");
  need(releasedSources.size === ledgerSourceNames.length + nativeNames.length, "Receipt release source closure differs");
  const consumedSources = new Set();
  for (const path of [...ledgerSourceNames.map(name => "packages/governed-execution/src/" + name), ...nativeNames.map(name => "node_modules/fs-ext/" + name)]) {
    const candidates = [...releasedSources.values()].filter(source => source.path.endsWith("/" + path));
    need(candidates.length === 1, "Receipt release source is missing or ambiguous: " + path);
    const source = candidates[0]; consumedSources.add(source.path);
    // Signed absolute capture paths remain unchanged. Committed ledger sources
    // come from this checkout; the native dependency's exact original release
    // bytes come from the retained appendix, not a fresh machine-specific build.
    const value = path.startsWith("node_modules/fs-ext/")
      ? retained.get(dependencyPrefix + path.slice("node_modules/fs-ext/".length))
      : await bytes(join(workspace, path));
    need(sha256(value) === hash(source.sha256, "receipt release source digest"), "Receipt verifier source bytes differ from the signed release: " + path);
  }
  need(consumedSources.size === releasedSources.size, "Receipt release has an unverified extra source");

  const journalRaw = retained.get("receipts/protected/commitments.jsonl").toString("utf8");
  need(journalRaw.endsWith("\n"), "Retained receipt journal has an uncommitted tail");
  const journal = journalRaw.slice(0, -1).split("\n").map(line => JSON.parse(line));
  need(journal.length === receipts.checkpoint.sequence && journal.length === manifest.protectedReceipts.referenceCount && journal.length <= policy.maxEntries, "Retained journal/checkpoint closure differs");
  const head = JSON.parse(retained.get("receipts/protected/head.json").toString("utf8"));
  verifyLedgerSignature(head, policy.signerPublicKey, "receipt head");
  need(head.schema === "finnor.s6.ledger-head.v1" && head.sequence === journal.length && head.checkpointDigest === receipts.checkpoint.checkpointDigest, "Signed receipt head differs from the selected checkpoint");
  const references = unique(receipts.references, reference => reference.id, "original protected references");
  const identities = new Set(), matchedReferences = new Set(), contentPaths = new Set();
  let previousCheckpoint = null, ordinaryPreimages = 0, sealedCiphertexts = 0;
  const verifierDigest = ledgerDigest(releaseBody.sourceDigests);
  for (const [index, receipt] of journal.entries()) {
    const body = verifyLedgerSignature(receipt, policy.signerPublicKey, "receipt journal entry " + (index + 1));
    const { checkpointDigest, ...preimage } = body;
    need(receipt.schema === "finnor.s6.ledger-receipt.v1" && receipt.kind === "REFERENCE" && receipt.sequence === index + 1 && receipt.previousCheckpoint === previousCheckpoint && ledgerDigest(preimage) === checkpointDigest, "Signed receipt sequence/checkpoint chain differs");
    need(receipt.releaseId === releaseBody.releaseId && receipt.verifierDigest === verifierDigest && receipt.policyDigest === receipts.policyDigest, "Receipt entry is outside the pinned verifier release");
    need(timestamp(receipt.appendAt, "receipt append time") <= timestamp(manifest.recoveryPoint.capturedAt, "selected point"), "Receipt entry is newer than the selected database cut");
    const identity = ledgerCanonical([receipt.kind, receipt.tenantId, receipt.identity]); need(!identities.has(identity), "Duplicate committed receipt identity"); identities.add(identity);
    const owners = policy.owners.filter(owner => owner.tenantId === receipt.tenantId && owner.principalId === receipt.principalId && owner.owner === receipt.semanticOwner);
    need(owners.length === 1 && owners[0].append === true && owners[0].read === true && receipt.rightsRefs.length > 0 && receipt.rightsRefs.every(right => owners[0].rightsRefs.includes(right)), "Receipt entry exceeds its pinned identity/rights scope");
    need(typeof receipt.sealed === "boolean" && (!receipt.sealed || owners[0].sealedAppend === true && owners[0].sealedRead === true), "Receipt sealed-content scope differs");
    need(receipt.contentFile === sha256(identity) + ".json", "Receipt content path is not bound to its committed identity");
    const path = "content/" + receipt.contentFile, content = retained.get("receipts/" + path);
    need(content && !contentPaths.has(path) && sha256(content) === hash(receipt.storedDigest, "receipt stored-content digest"), "Retained committed receipt content differs"); contentPaths.add(path);
    for (const reference of array(receipt.references, "receipt references")) {
      const expected = references.get(reference.id);
      need(expected && expected.contentDigest === reference.contentDigest, "Receipt content reference differs from the selected protected closure");
      same(receipt, expected.receipt, "exact protected receipt record"); matchedReferences.add(reference.id);
    }
    const stored = JSON.parse(content.toString("utf8"));
    if (receipt.sealed) {
      strings(Object.keys(stored), ["schema", "iv", "tag", "ciphertext"], "sealed content envelope fields");
      need(stored.schema === "finnor.s6.sealed-content.v1", "Retained sealed content envelope version differs");
      for (const field of ["iv", "tag", "ciphertext"]) need(typeof stored[field] === "string" && Buffer.from(stored[field], "base64").toString("base64") === stored[field], "Sealed envelope has invalid base64: " + field);
      need(Buffer.from(stored.iv, "base64").length === 12 && Buffer.from(stored.tag, "base64").length === 16 && Buffer.from(stored.ciphertext, "base64").length > 0, "Sealed envelope shape differs");
      sealedCiphertexts++;
    } else {
      need(ledgerDigest(stored) === receipt.requestDigest && stored.sealed === false, "Ordinary receipt request preimage differs");
      same(stored.rightsRefs, receipt.rightsRefs, "ordinary receipt request rights");
      const sourceReferences = [stored.reference, ...(stored.relatedReferences ?? [])];
      const commitments = sourceReferences.map(reference => {
        const { content, ...commitment } = object(reference, "ordinary content reference");
        need(ledgerDigest(content) === reference.contentDigest, "Ordinary reference content preimage differs");
        return commitment;
      });
      same(commitments, receipt.references, "ordinary request/reference commitments"); ordinaryPreimages++;
    }
    previousCheckpoint = checkpointDigest;
  }
  need(previousCheckpoint === head.checkpointDigest && ordinaryPreimages === 1 && sealedCiphertexts === 1, "Retained fixture checkpoint or ordinary/sealed content counts differ");
  strings([...matchedReferences], [...references.keys()], "retained protected reference closure");
  strings([...contentPaths], [...receiptFiles.keys()].filter(path => path.startsWith("content/")), "retained receipt content file closure");
  const witness = object(receipts.checkpoint.witness, "historical witness response"), witnessBody = verifyLedgerSignature(witness, policy.witness.publicKey, "historical witness response");
  need(witnessBody.schema === "finnor.s6.witness-response.v1" && witnessBody.ledgerId === policy.witness.ledgerId && witnessBody.signerDigest === ledgerDigest(policy.signerPublicKey) && ["READ", "ADVANCE"].includes(witnessBody.operation), "Historical witness identity differs");
  hash(witnessBody.nonce, "historical witness nonce");
  need(witnessBody.sequence === head.sequence && witnessBody.checkpointDigest === head.checkpointDigest && timestamp(witnessBody.acknowledgedAt, "historical witness acknowledgement") <= timestamp(manifest.recoveryPoint.capturedAt, "selected point"), "Historical signed witness checkpoint differs");
  const boundEvents = [];
  for (const event of dump.tables.work_events) {
    if (event.event_type !== "recovery_receipts_bound") continue;
    const payload = JSON.parse(event.payload);
    need(payload.ledgerCheckpoint === head.checkpointDigest, "Database Work names a different protected checkpoint");
    const bindings = unique(payload.references, reference => reference.id, "Work protected reference bindings");
    strings([...bindings.keys()], [...references.keys()], "Work protected receipt closure");
    for (const [id, binding] of bindings) {
      const reference = references.get(id);
      need(binding.digest === reference.contentDigest && binding.receiptDigest === digest(reference.receipt) && reference.receipt.tenantId === event.tenant_id, "Database Work receipt binding differs from retained signed bytes");
    }
    need(event.work_id === report.reconciliation.acknowledgedThroughCut.work.id, "Protected receipts were bound to a different original Work"); boundEvents.push(event.id);
  }
  strings(boundEvents, manifest.protectedReceipts.boundWorkEventIds, "signed original Work receipt events");
  result.checks.retainedReceipts = { exactFiles: receiptFiles.size, signatures: { release: 1, head: 1, journal: journal.length, historicalWitness: 1 },
    ordinaryContentPreimages: ordinaryPreimages, sealedCiphertextHashes: sealedCiphertexts, verifiedReleaseFiles: consumedSources.size, boundWorkEvents: boundEvents.length,
    checkpointDigest: head.checkpointDigest, retainedNativeDependencyFiles: nativeNames.length,
    dependencyQualification: "ORIGINAL_RETAINED_SIGNED_RELEASE_BYTES_HASHED_NOT_LOADED_OR_EXECUTED",
    qualification: "PUBLIC_SIGNATURES_AND_EXACT_BYTES_VERIFIED_SEALED_DECRYPTION_AND_FRESH_WITNESS_AVAILABILITY_NOT_REPEATED" };
  result.checks.sourceRetention = { recordedDisposition: retention.status, signedLogicalContentVerified: true, retainedAt: retention.retainedAt, completedPairsAtRetention: retention.completedPairsAtRetention,
    files: inventory.size, qualification: "RETENTION_RECORD_TIMESTAMPS_ARE_RECORDED_FACTS_ORIGINAL_CONTENT_IDENTITY_IS_CRYPTOGRAPHICALLY_RECHECKED" };
}
async function checkIntegrity(kind, expectedSuites) {
  const directory = join(integrityRoot, kind + "-integrity");
  const report = await json(join(directory, kind + "-integrity-report.json"));
  const cases = await json(join(directory, "vitest-results.json")); await bytes(join(directory, "regression.log"));
  const total = Object.values(expectedSuites).reduce((sum, value) => sum + value, 0);
  need(report.schema === `finnor.recovery.${kind}-integrity-regressions.v1` && report.status === "PASS" && report.vitestExitCode === 0, kind + " integrity runner did not pass");
  need(report.expectedTests === total && report.passed === total && report.failed === 0 && report.skipped === 0, kind + " integrity totals differ");
  need(cases.success === true && cases.numTotalTests === total && cases.numPassedTests === total && cases.numFailedTests === 0 && cases.numPendingTests === 0 && cases.numTodoTests === 0, kind + " Vitest totals differ");
  const suites = unique(array(cases.testResults, kind + " suites"), suite => suite.name, kind + " suite identities");
  strings([...suites.keys()], Object.keys(expectedSuites), kind + " declared suites");
  const summaries = unique(array(report.suites, kind + " runner suites"), suite => suite.path, kind + " runner suite identities");
  strings([...summaries.keys()], Object.keys(expectedSuites), kind + " runner declared suites");
  for (const [path, count] of Object.entries(expectedSuites)) {
    const suite = suites.get(path), summary = summaries.get(path);
    need(suite.status === "passed" && suite.assertionResults.length === count && suite.assertionResults.every(test => test.status === "passed"), kind + " suite has a missing, failed or skipped case: " + path);
    need(summary.passed === count && summary.failed === 0 && summary.skipped === 0, kind + " suite summary differs: " + path);
  }
  if (kind === "dispatch") {
    const authority = suites.get("tests/integration/recovery-authority.test.ts").assertionResults;
    for (const title of ["atomically provisions concurrent restricted roles across independent domains sharing the authority catalogs", "rolls back CREATE ROLE on a later binding failure and releases the provisioning lock"]) need(authority.some(test => test.fullName.endsWith(title) && test.status === "passed"), "Missing actual ACL provisioning regression: " + title);
  }
  const verifiedSourceFiles = await verifySourceFiles(workspace, report.sourceFiles, kind + " integrity sources");
  result.checks[kind + "Integrity"] = { passed: total, failed: 0, skipped: 0, verifiedSourceFiles, startedAt: report.startedAt, finishedAt: report.finishedAt };
}

try {
  const report = await json(join(evidence, "recovery-report.json"));
  need(report.schema === "finnor.recovery.loss-rehearsal.v1" && report.status === "PASS_CONTROLLED_REHEARSAL_WITH_DECLARED_SCOPE", "The supplied cohort is incomplete or failed; no partial cohort is accepted");
  need(report.samplesPerMethod === EXPECTED_PAIRS && report.sourceContentStable === true, "Expected one complete frozen 20-pair cohort");
  const finishedAt = timestamp(report.finishedAt, "cohort finish"), startedAt = timestamp(report.startedAt, "cohort start"); need(finishedAt >= startedAt, "Cohort timestamps are reversed");
  const envelope = await json(join(evidence, "signed-recovery-manifest.json"));
  const bundledKey = createPublicKey(await bytes(join(evidence, "backup-signer-public.pem")));
  need(bundledKey.type === "public" && bundledKey.asymmetricKeyType === "ed25519", "Exported signer must be an Ed25519 public key");
  const key = options.has("--trusted-key") ? createPublicKey(await bytes(resolve(options.get("--trusted-key")))) : bundledKey;
  need(key.type === "public" && key.asymmetricKeyType === "ed25519", "Selected signer must be an Ed25519 public key");
  const keyId = sha256(key.export({ type: "spki", format: "der" }));
  need(keyId === sha256(bundledKey.export({ type: "spki", format: "der" })), "Bundled signer differs from the selected key");
  need(envelope.schema === "finnor.recovery.signed-manifest.v1" && envelope.algorithm === "Ed25519" && envelope.keyId === keyId, "Signed manifest envelope identity differs");
  need(typeof envelope.signature === "string" && /^[A-Za-z0-9+/]{86}==$/.test(envelope.signature), "Manifest signature encoding is invalid");
  const manifest = object(envelope.manifest, "signed manifest"), manifestCanonical = canonical(manifest);
  need(verify(null, Buffer.from("finnor.recovery.signed-manifest.v1\0" + manifestCanonical, "utf8"), key, Buffer.from(envelope.signature, "base64")), "Ed25519 manifest signature is invalid");
  need(manifest.schema === "finnor.recovery.manifest.v1", "Unsupported signed manifest schema");
  const manifestSha256 = sha256(manifestCanonical), dumpSha256 = hash(manifest.database.dumpSha256, "signed dump digest");
  same(report.bundle, { manifestSha256, dumpSha256, artifactVersions: manifest.artifactVersions.length, receiptReferences: manifest.protectedReceipts.referenceCount }, "top-level signed bundle result");
  need(report.revision === manifest.release.commit && report.sourceContentSha256 === manifest.release.patchSha256, "Selected release/source binding differs");
  if (suppliedSelection.length) {
    need(manifest.backupId === options.get("--expected-backup-id") && manifest.release.commit === options.get("--expected-release-commit") && manifest.release.patchSha256 === options.get("--expected-source-sha256"), "Signed backup/release differs from the caller-selected recovery point");
  }
  result.checks.signedManifest = { manifestSha256, dumpSha256, keyId, backupId: manifest.backupId, release: manifest.release,
    trust: suppliedSelection.length ? "CALLER_SUPPLIED_KEY_AND_EXACT_SELECTION" : "BUNDLED_KEY_INTERNAL_CONSISTENCY_ONLY" };

  const inventory = await json(join(evidence, "source-content-manifest.json"));
  const recordedPaths = inventory.files.map(file => file.path);
  same(recordedPaths, [...recordedPaths].sort(), "source inventory ordering");
  const listed = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: checkout, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).split("\0")
    .filter(path => /^(finnor-os\/(apps|packages|scripts)\/|src\/|app\/|infra\/deployment\/production.contract.json$|(?:finnor-os\/)?(?:package[^/]*\.json|tsconfig[^/]*\.json)$|next.config\.)/.test(path))
    .filter(path => !path.includes("node_modules/")).sort();
  same(recordedPaths, listed, "complete current runtime-source path inventory");
  need(digest(inventory.files) === inventory.sha256 && inventory.sha256 === report.sourceContentSha256, "Source inventory canonical digest differs");
  result.checks.sourceInventory = { verifiedFiles: await verifySourceFiles(checkout, inventory.files, "runtime source inventory"), sha256: inventory.sha256,
    checkoutHead: execFileSync("git", ["rev-parse", "HEAD"], { cwd: checkout, encoding: "utf8" }).trim(), recordedRelease: report.revision };
  const deployment = await json(join(checkout, "infra/deployment/production.contract.json"));
  const classes = Object.keys(deployment.topology.computePlane.classes).sort();
  strings(classes, ["REALTIME", "INTERACTIVE", "BACKGROUND", "HEAVY"], "configured class contract");
  same(report.resources, { maxConnections: 24, sharedBuffers: "64MB", fsync: true, fullPageWrites: true, workerConcurrencyPerClass: 1,
    workerClassProcesses: 4, apiProcesses: 1, frontendProcesses: 1, browserContexts: 1 }, "declared replacement resource limits");
  const originalRoles = unique(array(report.originalRuntimeRoles.roles, "original runtime roles"), role => role.rolname, "original runtime role names");
  strings([...originalRoles.keys()], ["finnor_app", "finnor_worker"], "required runtime database roles");
  for (const role of originalRoles.values()) {
    need(role.rolcanlogin === true, "Runtime database role cannot log in");
    for (const flag of ["rolsuper", "rolcreaterole", "rolcreatedb", "rolreplication", "rolbypassrls"]) need(role[flag] === false, "Runtime database role has forbidden privilege: " + flag);
  }
  same(await json(join(evidence, "frontend-build.json")), report.frontendPreparation, "saved common frontend preparation");
  need(report.frontendPreparation.status === "PASS" && report.frontendPreparation.nodeVersion === report.node, "Common frontend preparation did not pass");

  const recoveryPoint = manifest.recoveryPoint, pointAt = timestamp(recoveryPoint.capturedAt, "recovery point");
  same(report.backup.recoveryPoint, recoveryPoint, "selected recovery point"); need(report.backup.dumpSha256 === dumpSha256, "Backup digest differs");
  const reconciliation = object(report.reconciliation, "data reconciliation"), acknowledged = object(reconciliation.acknowledgedThroughCut, "acknowledged point");
  const pendingJobs = array(acknowledged.pendingJobs, "original pending jobs"); need(pendingJobs.length === classes.length, "Original pending job class count differs");
  unique(pendingJobs, job => identifier(job.id, "original job identity"), "original pending jobs"); strings(pendingJobs.map(job => job.workloadClass), classes, "original pending classes");
  const expectedHandler = { REALTIME: "release_probe", INTERACTIVE: "reconciliation", BACKGROUND: "project_read_models", HEAVY: "purge_retention" };
  for (const job of pendingJobs) need(job.type === expectedHandler[job.workloadClass], "Unexpected fixture handler/class mapping");
  const originalDeadline = acknowledged.work.deadlineAt; identifier(acknowledged.work.id, "original Work identity"); timestamp(originalDeadline, "original Work deadline");
  need(reconciliation.originalWork.id === acknowledged.work.id && reconciliation.originalWork.deadlineAt === originalDeadline, "Original Work binding differs");
  const tableIntegrity = object(reconciliation.tableIntegrity, "table integrity records");
  need(digest(tableIntegrity) === hash(manifest.database.tableInventorySha256, "signed table inventory digest"), "Recorded table integrity inventory differs from signed closure");
  hash(manifest.database.schemaSha256, "signed schema digest");
  need(manifest.preparedImage && manifest.preparedImage.totalBytes === report.backup.imageBytes && manifest.preparedImage.postgresBinarySha256 === report.backup.postgresBinarySha256, "Prepared image size/binary identity differs from signed closure");
  hash(manifest.preparedImage.manifestSha256, "signed prepared image inventory digest");
  hash(manifest.preparedImage.postgresBinarySha256, "signed PostgreSQL binary digest");
  need(Object.keys(tableIntegrity).length === reconciliation.allTables, "Table inventory count differs");
  let rows = 0; for (const table of Object.values(tableIntegrity)) { rows += integer(table.rows, "recorded table row count"); hash(table.sha256, "recorded table digest"); }
  need(rows === reconciliation.allRows, "Row reconciliation total differs");
  same(reconciliation.artifactVersions, acknowledged.artifactVersions, "acknowledged artifact version records");
  const artifacts = unique(reconciliation.artifactVersions, artifact => artifact.versionId, "acknowledged artifact identities");
  need(artifacts.size === manifest.artifactVersions.length && artifacts.size === 2, "Signed two-version artifact closure differs");
  for (const version of manifest.artifactVersions) {
    const artifact = artifacts.get(version.versionId);
    need(artifact && artifact.documentId === version.documentId && artifact.sha256 === version.sha256 && artifact.sizeBytes === version.sizeBytes && version.storageBackend === "postgres", "Signed original artifact binding differs");
  }
  need(digest(reconciliation.receipts) === manifest.protectedReceipts.manifestSha256, "Protected receipt manifest differs from signed closure");
  strings(acknowledged.protectedReceiptIds, reconciliation.receipts.references.map(reference => reference.id), "acknowledged protected receipt IDs");
  need(digest(report.identityProvider.identities) === manifest.identityProvider.inventorySha256, "Identity inventory differs from signed closure");
  need(report.identityProvider.provider === manifest.identityProvider.provider && report.identityProvider.revision === manifest.identityProvider.revision, "Identity provider revision differs from signed closure");
  need(digest({ configuration: report.identityProvider.configuration, secretReferences: report.identityProvider.secretReferences ?? [] }) === manifest.identityProvider.configurationSha256, "Identity configuration differs from signed closure");
  same(report.sourceManagedSecretReads.map(({ name, secretId, versionId }) => ({ name, secretId, versionId })).sort((a, b) => a.name < b.name ? -1 : 1), manifest.managedSecrets.references, "original immutable secret versions");
  await checkRetainedSources(manifest, report);

  const pairs = unique(array(report.pairs, "pairs"), pair => integer(pair.sample, "pair ordinal", 1), "pair ordinals");
  const trials = unique(array(report.trials, "trials"), trial => trial.id, "trial identities");
  need(pairs.size === EXPECTED_PAIRS && trials.size === EXPECTED_PAIRS * METHODS.length, "The complete 20-pair/40-trial cohort is required");
  const readinessDigests = new Set(), durations = { logical: [], "prepared-image": [] };
  let priorLoss = pointAt;
  for (let ordinal = 1; ordinal <= EXPECTED_PAIRS; ordinal++) {
    const pair = pairs.get(ordinal); need(pair && pair.status === "PASS", "Pair did not pass: " + ordinal);
    const lossAt = timestamp(pair.lossDeclaredAt, "pair loss declaration"); need(lossAt > priorLoss && lossAt >= startedAt && lossAt <= finishedAt, "Pair loss times are not ordered within the cohort"); priorLoss = lossAt;
    need(pair.recoveryPointAgeMs === lossAt - pointAt && pair.recoveryPointAgeMs >= 0, "Pair recovery-point age is not derived from its actual loss declaration");
    same(pair.launchOrder, ordinal % 2 === 1 ? METHODS : [...METHODS].reverse(), "alternating launch order");
    need(pair.concurrency === "TWO_EQUAL_CONFIGURED_REPLACEMENTS_SHARED_HOST", "Pair resource/concurrency qualification differs");
    const pairPids = new Set();
    for (const method of METHODS) {
      const id = method + "-" + String(ordinal).padStart(2, "0"), trial = trials.get(id); need(trial && trial.status === "PASS" && trial.sample === ordinal && trial.method === method, "Missing or invalid trial: " + id);
      need(trial.lossDeclaredAt === pair.lossDeclaredAt && trial.recoveryPointAgeMs === pair.recoveryPointAgeMs && trial.dumpSha256 === dumpSha256, id + " has a different loss origin, recovery-point age or snapshot");
      same(trial.resources, report.resources, id + " configured resource parity"); same(trial.bundle, report.bundle, id + " signed bundle closure"); same(trial.runtimeRoles, report.originalRuntimeRoles, id + " installation role posture");
      need(trial.database.verifiedTables === reconciliation.allTables && trial.database.verifiedRows === reconciliation.allRows, id + " restored row/table count differs");
      integer(trial.database.verifiedForeignKeys, id + " verified foreign keys", 1); integer(trial.database.verifiedSequences, id + " verified sequences", 1);
      durations[method].push(finite(trial.elapsedMs, id + " loss-to-operation duration", Number.MIN_VALUE)); finite(trial.cleanupAfterVerifiedOperationMs, id + " separate cleanup duration");
      const runtime = await json(join(evidence, id + ".json")); same(runtime, trial.runtime, id + " standalone runtime evidence"); await bytes(join(evidence, id + ".json.log"));
      checkEmployee(runtime, manifest, report, id); checkReceipts(runtime.receipts, manifest, id); same(trial.receipts, runtime.receipts, id + " receipt outcome");
      const browserSidecar = await json(join(evidence, id + "-browser/employee-browser.json"));
      checkEarlierBrowser(browserSidecar, runtime.browser, id + " standalone browser evidence");
      for (const name of ["recovered-work.png", "recovered-artifact.png"]) { const png = await bytes(join(evidence, id + "-browser", name)); need(png.length > 8 && png.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")), id + " is missing a valid saved PNG header"); }
      const workerMap = checkWorkerSet(runtime.workers, pendingJobs, classes, id, 4);
      need(runtime.workers.originalDeadline === originalDeadline, id + " worker obligation deadline was changed");
      for (const worker of workerMap.values()) { need(!pairPids.has(worker.processId), "Concurrent arms reused a worker process ID"); pairPids.add(worker.processId); }
      const cleanup = runtime.workers.cleanup; need(cleanup?.status === "PASS" && cleanup.allChildrenExited === true && cleanup.processes.length === classes.length, id + " child cleanup did not complete");
      const closed = unique(cleanup.processes, child => child.workloadClass, id + " closed child classes");
      for (const [workloadClass, worker] of workerMap) { const child = closed.get(workloadClass); need(child && child.processId === worker.processId && child.exitCode === 0 && child.signal === null, id + " child exited uncleanly or is mismatched"); }

      const readiness = object(trial.readinessEvidence, id + " readiness evidence"); need(readiness.schema === "finnor.recovery.readiness.v1" && readiness.dumpSha256 === dumpSha256, id + " readiness point differs");
      for (const name of ["bundle", "database", "runtimeRoles"]) same(readiness[name], trial[name], id + " readiness " + name);
      same(readiness.receipts, runtime.receipts, id + " readiness receipts"); checkEmployee(readiness.runtime, manifest, report, id + " before admission");
      checkWorkerSet(readiness.runtime.workers, pendingJobs, classes, id + " before admission", 2);
      const preAdmission = structuredClone(runtime); delete preAdmission.trafficVerification; delete preAdmission.elapsedBeforeApiTeardownMs; delete preAdmission.workers.cleanup;
      preAdmission.workers.liveChecks = preAdmission.workers.liveChecks.slice(0, readiness.runtime.workers.liveChecks.length);
      checkEarlierBrowser(browserSidecar, readiness.runtime.browser, id + " browser before readiness");
      checkEarlierBrowser(readiness.runtime.browser, runtime.browser, id + " browser from readiness through admission");
      preAdmission.browser.productResponses = readiness.runtime.browser.productResponses;
      same(preAdmission, readiness.runtime, id + " immutable pre-admission runtime evidence");
      const computed = digest(readiness); need(computed === trial.traffic.readinessDigest && !readinessDigests.has(computed), id + " readiness digest mismatch or duplicate"); readinessDigests.add(computed);
      const traffic = trial.traffic;
      need(traffic.readinessRecordedAfterVerification === true && traffic.closedIngressStatus === 503 && traffic.authenticatedWorkThroughOpenedIngressStatus === 200 && traffic.unauthenticatedIngressStatus === 401 && traffic.servingProcessesAliveAtVerifiedEndpoint === true && traffic.fixtureOnly === true, id + " ingress admission evidence is incomplete");
      for (const [name, value] of Object.entries(traffic)) same(runtime.trafficVerification[name], value, id + " final traffic field " + name);
      need(runtime.trafficVerification.fourWorkerProcessesAliveAfterTrafficProbe === true, id + " lacks the post-traffic worker probe");
      same(runtime.trafficVerification.workerLiveness, runtime.workers.liveChecks.at(-1), id + " recorded post-traffic live probe");

      const versions = unique(array(trial.replacementSecretVersions, id + " replacement secrets"), value => value.name, id + " replacement secret names");
      strings(trial.managedSecretReads, [...versions.keys()], id + " managed secret read closure");
      const observations = array(trial.managedSecretVersionObservations, id + " secret version observations");
      strings([...new Set(observations.map(observation => observation.name))], [...versions.keys()], id + " observed secret names");
      for (const observation of observations) need(versions.get(observation.name)?.versionId === observation.versionId, id + " observed credential version differs");
      for (const original of manifest.managedSecrets.references) need(versions.get(original.name)?.versionId === original.versionId && versions.get(original.name)?.classification === "RESTORED_IMMUTABLE_CREDENTIAL", id + " original credential version was changed");
      need(observations.filter(observation => observation.name === "RECOVERY_WORKER_DATABASE_URL").length >= 5, id + " lacks separate SDK worker-secret observations for controller and four children");
    }
    need(pairPids.size === classes.length * METHODS.length, "Pair does not contain eight distinct class worker processes");
  }
  need(readinessDigests.size === 40, "Expected exactly 40 independently recomputed readiness digests");
  result.checks.cohort = { pairs: pairs.size, trials: trials.size, readinessDigests: readinessDigests.size, classes, sameSnapshot: dumpSha256, resources: report.resources };

  const faults = array(report.faults, "fault evidence"); need(faults.every(fault => fault.status === "PASS"), "A declared fault case failed");
  const writeFaults = unique(faults.filter(fault => fault.scenario === "loss-during-write-and-original-database-reappearance"), fault => fault.sample, "source-loss fault ordinals");
  need(writeFaults.size === EXPECTED_PAIRS, "Each pair must have actual source-loss/reappearance evidence");
  for (let sample = 1; sample <= EXPECTED_PAIRS; sample++) { const fault = writeFaults.get(sample); need(fault?.injection === "SIGQUIT_WITH_OPEN_TRANSACTION" && fault.acknowledgedPostCutRetainedOnOriginal === true && fault.uncommittedWriteRolledBack === true && fault.originalFixedCredentialsRejected === true, "Incomplete source loss/reappearance evidence for pair " + sample); }
  const interrupted = unique(array(reconciliation.unacknowledgedDuringLoss, "in-flight mutation accounting"), value => value.sample, "in-flight mutation ordinals");
  need(interrupted.size === EXPECTED_PAIRS, "In-flight mutation accounting must cover every pair");
  for (let sample = 1; sample <= EXPECTED_PAIRS; sample++) { const mutation = interrupted.get(sample); need(mutation?.table === "users" && mutation.field === "display_name" && mutation.acknowledged === false && mutation.expected === "ORIGINAL_VALUE", "Incomplete in-flight mutation accounting"); }
  need(reconciliation.acknowledgedAfterCut.length === 1, "Expected the one declared post-cut acknowledged mutation");
  const postCut = reconciliation.acknowledgedAfterCut[0]; need(postCut.disposition === "OUTSIDE_RECOVERY_POINT_REQUIRES_SOURCE_LOG_OR_CLIENT_RECONCILIATION_NOT_SILENTLY_REPLAYED" && timestamp(postCut.acknowledgedAt, "post-cut acknowledgement") > pointAt, "Post-cut acknowledgement was not separately accounted for");
  for (const scenario of ["missing-or-corrupt-signature", "missing-or-corrupt-receipt", "missing-or-corrupt-identity", "missing-or-corrupt-secret", "missing-or-corrupt-authority", "corrupt-prepared-image-byte", "loss-during-restore", "independent-witness-unavailable", "runtime-managed-secret-denied", "provider-acceptance-lost-response-empty-target-restore-and-original-worker-reappearance"]) need(faults.filter(fault => fault.scenario === scenario).length === 1, "Missing or duplicate declared fault case: " + scenario);
  const restoreFault = faults.find(fault => fault.scenario === "loss-during-restore"); need(restoreFault.injection === "TERMINATED_RESTORE_BACKEND_DURING_INSERT" && restoreFault.priorTargetStateExactlyPreserved === true && restoreFault.retryExactlyVerified === true && restoreFault.trafficReadinessNotGranted === true, "Restore interruption evidence is incomplete");
  const provider = await json(join(evidence, "provider-loss/ownership-loss-verification.json")); same(provider, report.providerLoss, "separate provider-loss report");
  need(provider.status === "PASS" && provider.lossBoundary === "provider-accepted-before-worker-persistence", "Strong provider-loss boundary was not exercised");
  need(timestamp(provider.recoveryPoint.capturedAt, "provider recovery point") < timestamp(provider.declaredLoss, "provider loss"), "Provider point does not predate loss");
  same(provider.sourcePersistenceAtLoss, { operation_status: "running", invocation_outcome: "request_may_have_left", job_status: "running" }, "actual provider source persistence at loss");
  same(provider.restoredOperation, { status: "succeeded", execution_state: "reconciled", verification_status: "verified" }, "native independent provider settlement");
  need(provider.originalInvocation.outcome === "request_may_have_left" && provider.originalJob.status === "quarantined", "Provider transport history or whole-job uncertainty was overwritten");
  need(provider.provider.physicalPosts === 1 && provider.provider.independentGets === 1 && provider.provider.records === 1 && provider.provider.authenticatedRequests === 2, "Provider request/readback counts differ");
  need(provider.staleWorker.refusedAtNativeProviderMarker === true && provider.staleWorker.oldProcessResumed === true && provider.staleWorker.additionalPostAttempted === false, "Original provider worker reappearance was not refused");
  for (const flag of ["exactUncertainStateRestoredToEmptyTarget", "snapshotPredatesProviderAcceptance", "stoppedBeforeWorkerCouldPersistProviderOutcome", "duplicateJobBlocked", "duplicateSemanticEffectBlocked", "uncertainInvocationHistoryPreserved", "independentReadbackSettledNativeOwner", "originalDeadlinePreserved"]) need(provider.invariants[flag] === true, "Missing provider invariant: " + flag);
  need(provider.provider.receipt.nativeOperationId === provider.original.operationId && provider.settlement.nativeOperationId === provider.original.operationId, "Provider operation identity differs");
  need(digest(provider.provider.receipt.request) === provider.provider.receipt.requestHash && provider.settlement.originalDeadline === provider.provider.receipt.request.originalDeadline, "Provider exact request/deadline binding differs");
  result.checks.faults = { sourceLossPairs: writeFaults.size, postCutAcknowledgements: reconciliation.acknowledgedAfterCut.length, restoredUncertainProviderOperation: provider.original.operationId, physicalProviderPosts: 1, independentProviderGets: 1, qualification: "SEPARATE_PROVIDER_FAULT_SCENARIO_NOT_INCLUDED_IN_EACH_TIMED_ENDPOINT" };

  const quantile = (values, probability) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * probability) - 1];
  const calculated = {};
  for (const method of METHODS) {
    const summary = report.comparison[method]; need(summary.count === EXPECTED_PAIRS && summary.failures === 0, "Method sample count/failure count differs");
    calculated[method] = { count: durations[method].length, p50Ms: quantile(durations[method], .50), p95Ms: quantile(durations[method], .95) };
    near(summary.p50Ms, calculated[method].p50Ms, method + " nearest-rank p50"); near(summary.p95Ms, calculated[method].p95Ms, method + " nearest-rank p95");
  }
  const ratio = calculated.logical.p95Ms / calculated["prepared-image"].p95Ms;
  near(report.comparison.p95Ratio, ratio, "p95 ratio"); near(report.target100x.measuredP95Ratio, ratio, "100x target ratio");
  need(report.comparison.p95Estimator === "nearest-rank" && report.comparison.browserIncludedEveryTrial === true && report.target100x.threshold === 100, "Estimator/endpoint/target qualification differs");
  need(report.target100x.status === (ratio >= 100 ? "MET_IN_CONTROLLED_REHEARSAL" : "NOT_MET"), "100x target status contradicts actual reported durations");
  result.checks.timingArithmetic = { ...calculated, p95Ratio: ratio, target100x: report.target100x.status, qualification: "RECOMPUTED_FROM_RECORDED_DURATIONS_NOT_AN_INDEPENDENT_CLOCK_MEASUREMENT" };

  await checkIntegrity("data", { "tests/integration/recovery-snapshot.test.ts": 6, "tests/integration/backup-restore.test.ts": 1, "tests/integration/recovery-manifest.test.ts": 7, "tests/integration/recovery-receipts.test.ts": 2 });
  await checkIntegrity("dispatch", { "tests/integration/recovery-authority.test.ts": 21, "tests/integration/recovery-queue.test.ts": 4, "tests/integration/queue.test.ts": 11, "tests/integration/scope2-effect-protocol.test.ts": 6 });
  const typecheck = await json(join(integrityRoot, "typecheck/focused-typecheck.json"));
  const compilerLog = (await bytes(join(integrityRoot, "typecheck/focused-typecheck.log"))).toString("utf8");
  need(typecheck.schema === "finnor.recovery.focused-typecheck.v1" && typecheck.status === "PASS" && typecheck.errorCount === 0 && typecheck.diagnostics.length === 0 && typecheck.sourceChangedDuringCheck.length === 0, "Focused typecheck did not pass on stable sources");
  need(typecheck.roots.length === 24 && typecheck.roots.every(root => root.status === "PASS" && root.syntacticDiagnostics === 0 && root.semanticDiagnostics === 0), "Focused compiler root count or diagnostics differ");
  need(typecheck.compilerOptions.noCheck === false && typecheck.compilerOptions.noEmit === true && typecheck.compilerOptions.strict === true, "Focused compiler weakened its declared checks");
  const loggedRoots = [...compilerLog.matchAll(/^PASS (.+) \(0 syntactic, 0 semantic diagnostics\)$/gm)].map(match => match[1]);
  strings(loggedRoots, typecheck.roots.map(root => root.path), "focused compiler logged root results");
  need(compilerLog.includes(`Resolved ${typecheck.program.totalFiles} real program files; checking only the 24 declared roots`) && /^FOCUSED RECOVERY TYPECHECK PASS: 0 diagnostics;/m.test(compilerLog), "Focused compiler log and structured results differ");
  await verifySourceFiles(workspace, typecheck.configuration, "compiler configuration"); await verifySourceFiles(workspace, typecheck.roots, "focused compiler roots");
  result.checks.focusedTypecheck = { roots: typecheck.roots.length, resolvedProgramFiles: typecheck.program.totalFiles, diagnostics: 0, qualification: typecheck.qualification };
  result.status = "PASS";
} catch (error) {
  result.status = "FAIL";
  result.failure = String(error instanceof Error ? error.message : error).replaceAll(checkout, "<checkout>");
  process.exitCode = 1;
} finally {
  result.finishedAt = new Date().toISOString(); result.elapsedMs = performance.now() - began; result.assertionsEvaluated = assertionCount;
  result.inputFiles = [...inputFiles.values()].sort((a, b) => a.path < b.path ? -1 : 1);
  if (!outputConflictsWithInput) {
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, JSON.stringify(result, null, 2) + "\n", { mode: 0o600 });
  }
  console.log("OFFLINE RECOVERY EVIDENCE", result.status, "—", result.checks.cohort?.trials ?? 0, "completed trial records verified");
  if (!outputConflictsWithInput) console.log("Evidence report:", portable(output));
  if (result.failure) console.error(result.failure);
}
