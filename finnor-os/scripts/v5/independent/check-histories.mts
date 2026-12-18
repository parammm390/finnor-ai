// L9. Bounded public test of an early commitment with late exceptions.
// Solver and Python checker consume the same submitted arena. Neither supplies
// the original population. Failure to cover it bars the resulting strategy.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { produceViability } from "../../../packages/epistemic-runtime/src/project-z/z3-viability/producer";
import type { PublicArena } from "../../../packages/epistemic-runtime/src/project-z/z3-viability/contracts";
import { comparePopulation, nominations } from "./roster.mjs";

const original: string[] = nominations({ sites: 7, exceptions: 2 });
assert.equal(original.length, 58);
function arena(backups: number, submitted: number) {
  const a: PublicArena = {
    schema: "finnor.z3.public-arena.v1",
    id: "local-delivery",
    observationMode: "PUBLIC_PERFECT_INFORMATION",
    resources: {
      capacity: backups,
      maximum: backups,
      obligationIds: [],
      renewalRefs: [],
      settlementRefs: [],
      unknownOccupiesCapacity: true,
    },
    states: [],
    edges: [],
    initial: ["start"],
    goals: [["done"]],
    assumptions: [],
  };
  function state(id: string, owner: "C" | "E", safe = true) {
    a.states.push({ id, owner, observation: id, safe, unknown: [], remaining: backups });
  }
  function edge(from: string, to: string, action = to) {
    a.edges.push({ from, to, action, renewalRef: null, settlementRef: null });
  }
  state("start", "E");
  for (const terminal of ["done", "breach"]) {
    state(terminal, "E", terminal === "done");
    edge(terminal, terminal);
  }
  for (const bit of ["0", "1"]) {
    const early = "commit" + bit,
      late = "late" + bit;
    state(early, "C");
    edge("start", early);
    state(late, "E");
    edge(early, late, "deliver" + bit);
    // Construct the submitted branch by flipping subsets, independently of
    // the exhaustive original enumeration above.
    const masks = [0];
    for (let i = 0; i < 7; i++) {
      masks.push(1 << i);
      if (submitted === 2) for (let j = 0; j < i; j++) masks.push((1 << i) | (1 << j));
    }
    masks.forEach((mask, i) => {
      const block = late + "-" + Math.floor(i / 8);
      if (i % 8 === 0) {
        state(block, "E");
        edge(late, block);
      }
      const vector = (mask ^ (bit === "0" ? 0 : 127)).toString(2).padStart(7, "0");
      const needed = [...vector].filter((value) => value !== bit).length;
      edge(block, needed <= backups ? "done" : "breach", bit + ":" + vector);
    });
  }
  return a;
}
const bindings = (a: PublicArena) => {
  const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
  return {
    tenantId: "lab",
    principalId: "observer",
    workId: "same-work",
    workInputId: "delivery",
    originalParentId: "lab-mandate",
    sourceRevision: "two-exceptions",
    rightsRevision: "public",
    mandateDigest: hash(original),
    observationDigest: hash(a.edges),
    resourceDigest: hash(a.resources),
    deadlineAt: "2027-01-01T00:00:00Z",
    codeDigest: hash("synthetic-commitment"),
  };
};
const cases = [arena(1, 1), arena(1, 2), arena(2, 2)].map((arena) => {
  const binding = bindings(arena);
  return { arena, binding, candidate: produceViability(arena, binding) };
});
const changed = { ...cases[1]!, candidate: cases[0]!.candidate };
const replies = execFileSync(
  "python3",
  ["-B", "packages/epistemic-runtime/src/project-z/z3-viability/nonconflicting-checker.py", "--batch"],
  {
    input: [...cases, changed].map((c) => JSON.stringify(c)).join("\n") + "\n",
    encoding: "utf8",
    timeout: 30000,
  },
)
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));
assert.deepEqual(
  replies.map((c) => c.status),
  ["VIABLE", "UNREALIZABLE", "VIABLE", "REJECTED"],
);
const coverage = cases.map(({ arena, candidate }, i) => {
  assert.equal(replies[i].arenaDigest, candidate.arenaDigest);
  const rows = arena.edges.map((e) => e.action).filter((a) => /^[01]:[01]{7}$/.test(a));
  const [producer, checker] = comparePopulation(original, rows, rows);
  assert(producer && checker);
  return {
    submitted: rows.length,
    missing: checker.missing.length,
    accepted: producer.complete && checker.complete && replies[i].status === "VIABLE",
  };
});
assert.deepEqual(
  coverage.map((c) => c.missing),
  [42, 0, 0],
);
assert.deepEqual(
  coverage.map((c) => c.accepted),
  [false, false, true],
);
console.log(
  JSON.stringify({
    revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    original: original.length,
    witnesses:cases.map(({arena,candidate},i)=>({rows:arena.edges.map(e=>e.action).filter(a=>/^[01]:[01]{7}$/.test(a)),producer:candidate.arenaDigest,checker:replies[i].arenaDigest})),
    coverage,
    statuses: replies.map((r) => r.status),
  }),
);
