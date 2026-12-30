// List candidate owners and call sites on a pinned revision. This is a
// reproducible search index. Only traced or exercised paths count as coverage.
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import assert from "node:assert/strict";

const [, , ref, output] = process.argv;
assert(ref && output && /^[\w./-]+$/.test(ref) && !ref.startsWith("-"), "Pass a revision and output CSV");
const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 128 * 1024 * 1024 }).trimEnd();
const root = git("rev-parse", "--show-toplevel");
const sha = git("rev-parse", "--verify", ref + "^{commit}");
const categories = {
  intake: "receiveWork|startWorkObjective|startOutcomePack|controlObjective|activeContext",
  planner: "GoalSpec|PlanGraph|planRevision|CompletionProof|planNodeId|WorkObjective",
  delivery: "enqueueJob|ScheduledScan|JobHandler|recoverRunnable|scheduleDue|setInterval|setTimeout|runLoop",
  dispatch: "workforceAssignment|agentProfile|claimStep|submitCommand|stepFence|advanceWorkflow",
  model: "LLMProvider|modelBudget|reserveModel|modelAttempt|completeProvider|admitMissionCompute|llmCalls",
  memory:
    "missionMemory|rememberMission|episodic|recallMission|plannerMission|evidenceSource|evidenceVersion|memoryScope",
  signal: "ingestIntegrationEvent|integration_events|workEventWait|workWakeClaim|missionSignals|pg_notify|LISTEN ",
  authority:
    "approvalRequest|canExerciseAuthority|authorityDecision|employeeVisibleWork|requireVisibleWork|approval_required",
  provider:
    "credentialRef|credentialVersion|authProfile|secretProvider|tenantIntegrations|externalOperations|providerInvocations",
  reconciliation:
    "reconciliationCase|unknown_outcome|recoverStale|externalObservation|observeExternalEffect|decisionReceipts",
  employee: "EmployeeDesk|readEmployeeDesk|DecisionHistory|reviewActionId|pendingApprovals|workCase|supplierExceptions",
};
const rows = [];
for (const [category, pattern] of Object.entries(categories)) {
  const matches = git(
    "-C",
    root,
    "grep",
    "-n",
    "-I",
    "-i",
    "-E",
    "-e",
    pattern,
    sha,
    "--",
    "finnor-os/packages",
    "finnor-os/apps",
    "src",
    "infra",
    "scripts",
    ":(exclude)**/migrations-bundle.ts",
    ":(exclude)**/node_modules/**",
    ":(exclude)**/*.lock",
    ":(exclude)**/test-results/**",
  );
  const index = new Map();
  for (const line of matches.split("\n")) {
    const match = line.match(/^[a-z0-9]+:([^:]+):(\d+):/);
    if (!match || !/\.(?:ts|mts|tsx|js|mjs|sql|py|sh)$/.test(match[1])) continue;
    const item = index.get(match[1]) ?? { count: 0, firstLine: Number(match[2]) };
    item.count++;
    index.set(match[1], item);
  }
  for (const [path, item] of index) rows.push([sha, category, path, item.firstLine, item.count]);
}
const quote = (v) => '"' + String(v).replaceAll('"', '""') + '"';
await writeFile(
  output,
  "revision,category,path,first_line,matching_lines\n" + rows.map((row) => row.map(quote).join(",")).join("\n") + "\n",
);
console.log(
  JSON.stringify({ revision: sha, files: new Set(rows.map((r) => r[2])).size, categoryFilePairs: rows.length }),
);
