// This classifies the evidence retained by the existing owners. It never executes a
// fixture, replaces the owning oracle, or turns an unavailable mode into a pass.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const registered = Object.freeze({
  native: ["W1-native-owner-proof"],
  abc: ["A-owner-backed-adaptive-P1", "B-atomic-endpoint-admission", "C-recovery-currentness-outstanding"],
  "internal-read-standing": ["W1-internal-primary-research", "W1-internal-standing"],
  "internal-pressure": ["W1-internal-pressure"],
  "internal-revocation": ["W1-internal-revocation"],
  "internal-sequential": ["W1-internal-sequential"],
  "internal-drift": ["W1-internal-drift"],
});
// The inner owning suite retains additional report/oracle witnesses. Its
// outer case names are a different namespace and cannot substitute for these.
const ownerWitnessIds = Object.freeze({
  abc: [], "internal-read-standing": ["W003", "W012", "W013", "W004"],
  "internal-pressure": ["W006", "W015"], "internal-revocation": ["W007"],
  "internal-sequential": ["W011"], "internal-drift": ["W014"],
});
const digest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const sha = value => typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
// This boundary is independent of the Python producer: a reported key must
// never choose the file that vouches for that key. The fifth input is the
// actual child program selected by run-linux-owning-episode.py for this mode.
const inputPaths = mode => Object.hasOwn(registered, mode) ? [
  "package-lock.json", "finnor-os/package-lock.json", "finnor-os/scripts/p2/run-e2e.mts",
  "finnor-os/scripts/postz-w1/requirements-native.txt",
  "finnor-os/scripts/postz-w1/" + (mode === "native" ? "native-run.py" : "owning-suite-run.py"),
] : [];
const sourceRoot = fileURLToPath(new URL("../../../", import.meta.url));
const completeHashes = (value, paths) => value !== null && typeof value === "object" && !Array.isArray(value) &&
  paths.length > 0 && Object.keys(value).length === paths.length && paths.every(path => Object.hasOwn(value, path) &&
    typeof value[path] === "string" && /^[a-f0-9]{64}$/.test(value[path]));

function committedInputs({ mode, sourceSha, sourceTree }) {
  const paths = inputPaths(mode);
  if (!paths.length || !sha(sourceSha) || !sha(sourceTree)) return null;
  const git = (...args) => execFileSync("git", ["--no-replace-objects", "-C", sourceRoot, ...args],
    { stdio:["ignore","pipe","pipe"], timeout:10_000, maxBuffer:16 * 1024 * 1024 });
  try {
    const cut = git("show", "-s", "--no-show-signature", "--no-notes", "--no-decorate", "--format=%H:%T", sourceSha + "^{commit}").toString().trim();
    if (cut !== sourceSha + ":" + sourceTree) return null;
    return Object.fromEntries(paths.map(path => [path,
      createHash("sha256").update(git("cat-file", "blob", sourceTree + ":" + path)).digest("hex")]));
  } catch { return null; } // Missing object or blob is unverified, never a data-dependent fallback.
}

const numericId = value => typeof value === "string" && /^[1-9]\d{0,19}$/.test(value);
const array = value => Array.isArray(value) ? value : [];
const empty = value => Array.isArray(value) && value.length === 0;
const noFailureCodes = value => value === undefined || empty(value);
// The fixed Linux disposal owner always records these observed process and
// open-file censuses before it can declare its own shutdown successful.
const cleaned = shutdown => shutdown?.complete === true && shutdown.postgres?.status === "PASS" &&
  shutdown.postgres.clusterStopped === true && shutdown.postgres.directoryRemoved === true &&
  empty(shutdown.postgres.remainingProcesses) && empty(shutdown.postgres.openPids);
const code = value => typeof value === "string" && /^(?:[A-Z][A-Z0-9_]{4,127})$/.test(value);
const exception = value => ["AssertionError", "TimeoutExpired", "FileNotFoundError", "InterruptedError",
  "JSONDecodeError", "OSError", "ValueError", "BlockingIOError", "KeyError"].includes(value) ? value : null;

export function classify({ mode, sourceSha, sourceTree, runId, runAttempt, steps = {}, outer, inner, observed, expectedInputSources, malformed = [] }) {
  const ids = Object.hasOwn(registered, mode) ? registered[mode] : [];
  const native = mode === "native", limit = native ? 300 : 1200;
  const innerStatus = native ? "PASS_LOCAL_NATIVE_BOOTSTRAP" :
    mode === "abc" ? "PASS_LOCAL_OWNING_SOURCE_SUITE" : "PASS_LOCAL_INTERNAL_OWNING_GROUP";
  const checks = new Set();
  const require = (predicate, reason) => { if (!predicate) checks.add(reason); };
  require(ids.length, "UNKNOWN_MODE");
  require(sha(sourceSha) && sha(sourceTree) && outer?.sourceCommit === sourceSha &&
    outer?.sourceTree === sourceTree && outer?.mode === mode, "EXACT_CUT_OR_MODE_UNPROVEN");
  if (outer) {
    const paths = inputPaths(mode);
    if (!completeHashes(expectedInputSources, paths)) require(false, "COMMITTED_INPUT_SOURCES_UNAVAILABLE");
    else require(completeHashes(outer.inputSources, paths) && paths.every(path => outer.inputSources[path] === expectedInputSources[path]),
      "OWNER_INPUT_SOURCES_MISMATCH");
  }
  require(numericId(runId) && numericId(runAttempt), "CI_RUN_IDENTITY_MISSING");
  require(steps.preflight === "success", "FIXED_JAIL_PREFLIGHT_NOT_PASSED");
  require(steps.owner === "success", "ORIGINAL_DRIVER_NOT_PASSED");
  require(steps.preservation === "success", "PRESERVED_CHECKOUT_NOT_PROVEN");
  require(!malformed.length, "MALFORMED_OWNER_RECEIPT");
  require(outer?.schema === "finnor.w1.linux-owning-episode.v1" &&
    outer?.status === "PASS" && outer?.childExitCode === 0 &&
    outer?.limits?.originalBodySeconds === limit && outer?.limits?.cleanupSeconds === 60 &&
    outer?.limits?.initialDiskBytes === 4 * 2**30 && outer?.limits?.initialMemoryBytes === 4 * 2**30 &&
    outer?.limits?.continuousDiskBytes === 3 * 2**30 && outer?.limits?.additionalDiskBytes === 4 * 2**30 &&
    !outer?.failureType && noFailureCodes(outer?.failureCodes) && !outer?.cleanupRequiredAfterDriver && !outer?.ownedProcessesStillPresent, "ORIGINAL_EPISODE_NOT_PASSED");
  require(inner?.schema === (native ? "finnor.w1.native-bootstrap-runner.v1" : "finnor.w1.owning-suite-bootstrap.v1")
    && inner?.status === innerStatus && inner?.childExitCode === 0 && inner?.limitSeconds === limit && !inner?.failureType && !inner?.cleanupFailure && noFailureCodes(inner?.failureCodes)
    && (!native ? inner?.mode === mode && inner?.ownedChildStopped === true :
      inner?.campaignExecuted === true && inner?.nativeStoryPresent === true && inner?.mountedRequired === false &&
      inner?.exitCode === 0 && inner?.terminalChildExitCode === 0 && cleaned(inner?.shutdown) &&
      inner?.owningArtifactsPass === true && inner?.independentOracleStatus === "PASS"),
    "ORIGINAL_OWNER_NOT_PASSED");
  // A nominally successful inner owner must agree with its own retained
  // observations. ABC produces original owningIds and no subcase files.
  if (Object.hasOwn(ownerWitnessIds, mode) && inner?.status === innerStatus) {
    const expected = ownerWitnessIds[mode];
    require(Array.isArray(inner.owningIds) && inner.owningIds.length === ids.length &&
      ids.every((id, i) => inner.owningIds[i] === id) &&
      Array.isArray(inner.cases) && inner.cases.length === expected.length && expected.every((id, i) => {
        const row = inner.cases[i];
        return row?.id === id && row.status === "PASS" && digest(row.reportSha256) && digest(row.independentOracleSha256);
      }), "OWNER_CASE_WITNESSES_MISMATCH");
  }
  require(observed?.status === "PASS_LOCAL" && cleaned(observed?.shutdown), "OWNER_RESULT_OR_CLEANUP_INCOMPLETE");
  const rows = array(observed?.cases);
  require(observed?.cases && rows.length === ids.length && ids.every((id, i) => rows[i]?.id === id),
    "ORIGINAL_CASE_POPULATION_MISMATCH");
  const failingCases = [];
  for (const id of ids) {
    const found = rows.filter(r => r?.id === id);
    if (found.length === 1 && found[0].status === "PASS" && empty(found[0].failureCodes)) continue;
    const row = found[0];
    failingCases.push({ id, status: !found.length ? "UNKNOWN" :
      found.length > 1 ? "UNKNOWN" : ["FAIL","NOT_RUN"].includes(row?.status) ? row.status : "UNKNOWN",
    failureCodes: !found.length ? ["NO_TERMINAL_CASE_OBSERVATION"] : array(row?.failureCodes).filter(code).slice(0, 16) });
  }
  require(!failingCases.length, "REQUIRED_CASE_NOT_PASSED");
  const ownerStarted = outer != null || inner != null || observed != null || malformed.length > 0;
  const failureCodes = [...new Set([...checks, ...array(outer?.failureCodes).filter(code), ...array(inner?.failureCodes).filter(code)])];
  return { schema: "finnor.w1.finite-outcome.v1", sourceSha: sha(sourceSha) ? sourceSha : null,
    sourceTree: sha(sourceTree) ? sourceTree : null, runId: numericId(runId) ? runId : null,
    runAttempt: numericId(runAttempt) ? runAttempt : null, mode: ids.length ? mode : null,
    status: !ownerStarted && steps.owner === "skipped" ? "NOT_RUN" : checks.size ? "FAIL" : "PASS",
    stage: !ownerStarted ? "OWNER_NOT_STARTED_OR_RECEIPT_MISSING" :
      !inner || !observed || observed?.shutdown?.complete !== true || rows.length !== ids.length ? "OWNER_STARTED_OR_RECEIPT_INCOMPLETE" : "OWNER_COMPLETED",
    failureType: exception(inner?.failureType) ?? exception(outer?.failureType),
    failureCodes, failingCases };
}

export function readOutcome(root, identity) {
  const digests = {}, malformed = [];
  const read = name => {
    const path = join(root, name);
    try {
      if (!existsSync(path)) return null;
      const bytes = readFileSync(path);
      digests[name] = createHash("sha256").update(bytes).digest("hex");
      const document = JSON.parse(bytes);
      if (!document || typeof document !== "object" || Array.isArray(document)) throw Error("invalid receipt");
      return document;
    } catch { malformed.push(name); return null; }
  };
  const outer = read("receipt.json"), observed = read("owning-observations.json");
  const inner = read(identity.mode === "native" ? "w1-runner-receipt.json" : "owning-suite-runner-receipt.json");
  return { ...classify({ ...identity, outer, inner, observed, malformed,
    expectedInputSources: outer ? committedInputs(identity) : null }), receiptSha256: digests };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const root = process.env.W1_RECEIPT_ROOT;
  if (!root) throw Error("W1_RECEIPT_ROOT_REQUIRED");
  const summary = readOutcome(root, { mode: process.env.W1_MODE, sourceSha: process.env.GITHUB_SHA,
    sourceTree: process.env.W1_TREE, runId: process.env.GITHUB_RUN_ID, runAttempt: process.env.GITHUB_RUN_ATTEMPT,
    steps: { preflight: process.env.W1_PREFLIGHT, owner: process.env.W1_OWNER, preservation: process.env.W1_PRESERVED } });
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "terminal-summary.json"), JSON.stringify(summary, null, 2) + "\n", { mode: 0o600 });
  console.log(JSON.stringify(summary));
  if (summary.status !== "PASS") process.exitCode = 1;
}
