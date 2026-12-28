import { expect, it } from "vitest";
import { appendDocumentVersion } from "@finnor/data-platform";
import { actor, tenantId, userId, database } from "./planner-native-fixture";
import { admit, prepare } from "./planner-review-fixture";
import { selectPlanRevision } from "../../packages/orchestration/src/plan-runtime";
import { executeTenantOperationalQuery } from "../../packages/orchestration/src/operational-query-runtime";
import { AnalysisQuerySchema } from "../../packages/shared-types/src/operational-queries";

async function selected(text: string, records: unknown) {
  const input = await prepare(text, records);
  const planning = await input.plan();
  const node = planning.compilation.selected?.graph?.nodes.find(n => n.kind === "query");
  const query = AnalysisQuerySchema.parse(node?.request);
  const select = () => selectPlanRevision({ planning, tenantContext: actor, ...input.binding });
  const read = () => executeTenantOperationalQuery(tenantId, query, { ...input.binding, userId, employeeId: userId });
  return { input, planning, select, read };
}

const task = "Show total margin by line.";
const next = [{ line: "K", price: 23, cost: 16 }];
const margin = {
  records: [{ line: "A", price: 10, cost: 4 }],
  examples: { metric: "margin", fields: ["price", "cost"],
    train: [[3, 6], [6, 1], [11, 2], [5, 10]].map(([a,b]) => ({ input: [a,b], output: a! - b! })),
    checks: [[5, 3], [9, 8], [4, 13]].map(([a,b]) => ({ input: [a,b], output: a! - b! })) },
};
it("withdraws an inferred operation when only its original evidence changes", async () => {
  await admit(task, margin);
  const pinned = await selected(task, next);
  await pinned.select();
  expect((await pinned.read()).data.rows).toMatchObject([{ group: "K", numerator: "7" }]);
  const proposed = await selected(task, next);
  const { rows: [basis] } = await database.admin.query(
    `SELECT request->'dataset'->'source' AS source FROM finnor_os.capability_runs WHERE id=$1`,
    [pinned.planning.compilation.methodDecision!.runId]);
  await database.db.withTenant(tenantId, async db => {
    await appendDocumentVersion(db, { tenantId, documentId: basis.source.documentId,
      origin: "manual_upload", actor: userId, format: "unknown",
      head: { kind: "current", key: "default", expectedVersionId: basis.source.versionId },
      mediaType: "application/json", bytes: Buffer.from(JSON.stringify({ records: [] })) });
  }, userId);
  const decision = (await (await prepare(task, next)).plan()).compilation.methodDecision;
  expect.soft(decision?.methods).toHaveLength(0);
  await expect.soft(pinned.read()).rejects.toThrow(/WITHDRAWN/);
  await expect(proposed.select()).rejects.toThrow(/WITHDRAWN/);
}, 120000);

const observations = [
  [4,3,2], [21,5,6], [2,9,4], [9,4,8], [7,0,3], [3,8,7], [8,10,2], [6,12,0],
  [11,4,9], [12,2,8], [0,4,7], [7,9,11], [1,1,10], [25,3,4], [16,9,2], [7,12,6],
] as const;
const ranking = "Which line has the highest total yield?";
function ledger(year: number, realized: (price: number, cost: number, units: number) => number) {
  return {
    history: observations.map(([price, cost, units], i) => ({
      observed_at: new Date(Date.UTC(year, 1, i+1)).toISOString(),
      price, cost, units, yield: realized(price, cost, units),
    })).reverse(),
    records: [{ line: "P", price: 83, cost: 27, units: 2 }],
  };
}

it("finds a redundant field, then a nonlinear correction, and replays older Work without migrating it", async () => {
  const old = ledger(2020, (p,c) => p-c);
  const revised = ledger(2021, (p,c,u) => Math.max(0,p-c)*u);
  await admit(ranking, old);
  const unlabelled = [
    { line: "K", price: 23, cost: 16, units: 2 },
    { line: "L", price: 10, cost: 7, units: 6 },
    { line: "L", price: 1, cost: 13, units: 4 },
  ];
  const first = await selected(ranking, unlabelled);
  await first.select();
  expect((await first.read()).data.rows).toMatchObject([{ group: "K", numerator: "7" }]);
  const unchanged = ledger(2021, (p,c) => p-c);
  unchanged.history[0]!.price += 5;
  unchanged.history[0]!.yield += 5;
  const stable = await selected(ranking, unchanged);
  expect(stable.planning.compilation.methodDecision?.runId).toBe(first.planning.compilation.methodDecision!.runId);
  const otherSchema = await prepare(ranking, unlabelled.map(item => ({ ...item, unverified_units: 2 })));
  expect((await otherSchema.plan()).compilation.methodDecision?.methods).toHaveLength(0);
  const conflict = structuredClone(revised);
  conflict.history[0]!.yield++;
  await admit(ranking, conflict, true);
  expect((await first.read()).data.rows[0]?.group).toBe("K");
  await admit(ranking, revised);
  const later = await selected(ranking, unlabelled);
  expect((await later.input.plan(true)).compilation.selected?.candidateKey).toBe("ask");
  await later.select();
  const decision = await later.read();
  expect(decision.data).toMatchObject({ rows: [{ group: "L", numerator: "18" }],
    recognizedProfitMinor: null, basis: "INFERRED_FROM_EXAMPLES" });
  expect((await first.read()).data.rows[0]?.group).toBe("K");
  const { rows } = await database.admin.query(
    `SELECT result->'comparison' AS report FROM finnor_os.capability_runs WHERE id=ANY($1::uuid[]) ORDER BY created_at`,
    [[first, later].map(p => p.planning.compilation.methodDecision!.runId)]);
  expect(rows[0].report).toMatchObject({ selected: "delete", omitted: ["units"] });
  expect(rows[1].report).toMatchObject({ selected: "nested", cut: { trainCount: 8, checkCount: 8 } });
  expect(rows[1].report.parent.later.misses).toBeGreaterThan(0);
  const source = later.planning.compilation.methodDecision!;
  const raced = await selected(ranking, unlabelled);
  await database.db.withTenant(tenantId, async db => {
    await appendDocumentVersion(db, { tenantId, documentId: source.sourceDocumentId!,
      origin: "manual_upload", actor: userId, format: "unknown",
      head: { kind: "current", key: "default", expectedVersionId: source.sourceVersionId! },
      mediaType: "application/json", bytes: Buffer.from(JSON.stringify({ records:
        unlabelled.map((r, i) => ({ ...r, yield: [14,-12,0][i] })) })) });
  }, userId);
  await expect(raced.select()).rejects.toThrow(/WITHDRAWN/);
  const retried = await prepare(ranking, unlabelled);
  expect((await retried.plan()).compilation.methodDecision?.methods).toHaveLength(0);
  expect((await first.read()).data.rows[0]?.group).toBe("K");
  expect(rows[1].report.rivals.find((r: {family: string}) => r.family === "nested").later.worstError).toBe("0");
}, 120000);
