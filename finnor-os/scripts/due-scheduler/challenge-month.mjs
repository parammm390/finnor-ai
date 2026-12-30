// Attempt to turn a real month into a passing but unearned result.
// Work only on copies. The original input directories stay read-only.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, writeFile, copyFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const [, , before, after] = process.argv;
assert(before && after, "Pass baseline and candidate evidence directories");
const score = fileURLToPath(new URL("./compare-month.mjs", import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), "finnor-month-challenge-"));
const original = JSON.parse(await readFile(join(after, "month.json"), "utf8"));
const target = original.rows.findIndex((row) => row.verified);
assert(target >= 0, "Use a run with at least one actual verification");
const edits = [
  ["drop a mandate", (m) => m.rows.pop()],
  [
    "omit the restart",
    (m) => {
      m.inputs = m.inputs.filter((i) => i.stage !== "worker restart");
    },
  ],
  [
    "supply another tenant's row twice",
    (m) => {
      m.rows[1] = m.rows[0];
    },
  ],
  [
    "claim a missing query receipt",
    (_, row) => {
      row.facts.reads = 0;
    },
  ],
  [
    "repeat a wake without reporting it",
    (_, row) => {
      row.facts.wakes = 2;
    },
  ],
  [
    "hide an action",
    (_, row) => {
      row.facts.actions = 1;
    },
  ],
  [
    "raise the action allowance",
    (_, row) => {
      row.facts.max_actions = 1;
    },
  ],
  [
    "conceal overspend",
    (_, row) => {
      row.facts.reserved = String(Number(row.facts.budget) + 1);
    },
  ],
  [
    "close at the exclusive cutoff",
    (_, row) => {
      row.facts.completed_at = row.facts.deadline_at;
    },
  ],
  [
    "change the operator's authority",
    (m) => {
      m.summary.identity.rolbypassrls = true;
    },
  ],
  [
    "use proof before the last source change",
    (_, row) => {
      row.eligibleAt = Date.parse(row.facts.completed_at) + 1;
    },
  ],
  [
    "claim a suspended owner",
    (_, row) => {
      row.actorStatus = "suspended";
    },
  ],
];
try {
  await copyFile(join(after, "schedule.json"), join(scratch, "schedule.json"));
  for (const [label, mutate] of [["unaltered", null], ...edits]) {
    const month = structuredClone(original);
    mutate?.(month, month.rows[target]);
    await writeFile(join(scratch, "month.json"), JSON.stringify(month));
    const output = join(scratch, label + ".json");
    const result = spawnSync(process.execPath, [score, before, scratch, output], { encoding: "utf8" });
    assert.equal(result.error, undefined);
    if (mutate) {
      // An honest month with misses also exits 1, but still writes the
      // scored ledger. An assertion must reject each invalid input itself.
      assert.equal(result.status, 1, label);
      assert.match(result.stderr, /AssertionError/, label);
      await assert.rejects(readFile(output), { code: "ENOENT" });
    } else {
      const ledger = JSON.parse(await readFile(output, "utf8"));
      assert.equal(result.status, ledger.passes ? 0 : 1);
      assert.equal(ledger.paired.length, 60);
    }
  }
  console.log("Control ledger reproduced. Rejected " + edits.length + " inconsistent submissions.");
} finally {
  await rm(scratch, { recursive: true, force: true });
}
