import { configureAgentProfile } from "../../packages/orchestration/src/workforce-runtime";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { it, expect } from "vitest";
import { startWorkObjective } from "../../packages/orchestration/src/objective-loop";
import { resolveInstructionRoute } from "../../packages/orchestration/src/instruction-routing";
import { createDefaultPluginRegistry, FinnorOrchestrator } from "@finnor/orchestration";
import { database, tenantId, userId, actor } from "./planner-native-fixture";
import { selectPlanRevision } from "../../packages/orchestration/src/plan-runtime";
import { executeTenantOperationalQuery } from "../../packages/orchestration/src/operational-query-runtime";
import { changePlannerActivation } from "../../packages/orchestration/src/capabilities/planner-activation";
import { AnalysisQuerySchema } from "../../packages/shared-types/src/operational-queries";

import { admit, document, planner, prepare, report, revision } from "./planner-review-fixture";
let pairs = 0;
async function transfer(text: string, data: unknown, expected: [string, string, number][], expectedRevision: number) {
  const input = await prepare(text, data);
  const guidedFirst = ++pairs % 2 === 0;
  const timed = async (disabled: boolean) => {
    const start = performance.now();
    const plan = await input.plan(disabled);
    return { plan, ms: performance.now() - start };
  };
  const a = await timed(!guidedFirst),
    b = await timed(guidedFirst);
  const { plan: disabled, ms: disabledMs } = guidedFirst ? b : a;
  const { plan: guided, ms: reviewedMs } = guidedFirst ? a : b;
  expect(disabled.compilation.selected?.candidateKey).toBe("ask");
  const decision = guided.compilation.methodDecision;
  expect(decision, JSON.stringify(guided.compilation.candidates[0]?.violations)).toMatchObject({
    reason: "REVIEWED_ANALYSIS",
    activationRevision: expectedRevision,
  });
  expect(decision!.bytes).toBeLessThanOrEqual(1536);
  const node = guided.compilation.selected?.graph?.nodes.find((n) => n.kind === "query");
  expect(node, JSON.stringify(guided.compilation.candidates[0]?.violations)).toBeDefined();
  const request = AnalysisQuerySchema.parse(node!.request);
  const read = () => executeTenantOperationalQuery(tenantId, request, { ...input.binding, userId, employeeId: userId });
  await expect(read()).rejects.toThrow(/PLAN_REQUIRED/);
  await selectPlanRevision({ planning: guided, tenantContext: actor, ...input.binding });
  const result = await read();
  expect(result.status).toBe("ok");
  expect(result.execution?.status).toBe("succeeded");
  const rows = result.data.rows as { group: string; numerator: string; denominator: number }[];
  expect(rows.map((r) => [r.group, r.numerator, r.denominator])).toEqual(expected);
  expect(result.data.recognizedProfitMinor).toBeNull();
  await expect(
    executeTenantOperationalQuery(tenantId, request, { ...input.binding, userId: randomUUID() }),
  ).rejects.toThrow();
  await expect(
    executeTenantOperationalQuery(
      tenantId,
      { ...request, answerDigest: "f".repeat(64) },
      { ...input.binding, userId, employeeId: userId },
    ),
  ).rejects.toThrow();
  report({
    kind: "transfer",
    text,
    records: Array.isArray(data) && data.length > 128 ? data.length : data,
    disabled: disabled.compilation.selected?.candidateKey,
    query: request,
    decision,
    expected,
    actual: result.data,
    disabledMs,
    reviewedMs,
    guidedFirst,
  });
  return { input, read };
}

function examples(fn: (a: number, b: number, c: number) => number) {
  const samples = [
    [9, 2, 4],
    [2, 7, 3],
    [5, 1, 8],
    [13, 7, 6],
    [1, 11, 9],
    [14, 3, 2],
    [6, 7, 0],
    [15, 6, 1],
  ].map((input) => ({ input, output: fn(input[0]!, input[1]!, input[2]!) }));
  return {
    metric: "recovery",
    fields: ["billed", "allowed", "units"],
    train: samples.slice(0, 4),
    checks: samples.slice(4),
  };
}

it("synthesizes and reviews plans, transfers them across schemas, and rechecks the selected query on dispatch", async () => {
  await admit("Compute total units times price by zone where late above 2.", {
    records: [
      { sku: "P", units: 10, late: 4 },
      { sku: "Q", units: 4, late: 0 },
    ],
    lookup: {
      key: "sku",
      records: [
        { sku: "P", price: 115, zone: "East" },
        { sku: "Q", price: 150, zone: "West" },
      ],
    },
  });
  const first = await transfer(
    "Report combined hours multiplied by rate per ward with delay exceeds 3.",
    {
      records: [
        { staff: "N", hours: 7, delay: 5 },
        { staff: "M", hours: 4, delay: 3 },
        { staff: "M", hours: 6, delay: 4 },
        { staff: "K", hours: 2, delay: 8 },
      ],
      lookup: {
        key: "staff",
        records: [
          { staff: "M", rate: 62, ward: "A" },
          { staff: "N", rate: 38, ward: "B" },
          { staff: "K", rate: 53, ward: "A" },
        ],
      },
    },
    [
      ["A", "478", 1],
      ["B", "266", 1],
    ],
    1,
  );
  await admit("Which branch has the highest average invoiced minus spent?", [
    { branch: "a", invoiced: 25, spent: 36 },
    { branch: "b", invoiced: 31, spent: 9 },
  ]);
  await transfer(
    "Find top 1 mean generated minus consumed for each turbine.",
    [
      { turbine: "alpha", generated: 40, consumed: 11 },
      { turbine: "beta", generated: 25, consumed: 2 },
      { turbine: "alpha", generated: 24, consumed: 5 },
    ],
    [["alpha", "48", 2]],
    2,
  );
  const records = [
    { seller: "east", billed: 7, allowed: 3, units: 4 },
    { seller: "west", billed: 6, allowed: 7, units: 9 },
  ];
  await admit("Show sum of recovery by seller.", { records, examples: examples((a, b, c) => (a - b) * c) });
  const claims = [
    { channel: "affiliate", billed: 91, allowed: 28, units: 6 },
    { channel: "web", billed: 24, allowed: 31, units: 3 },
  ];
  const pinned = await transfer(
    "Compute combined recovery for each channel.",
    claims,
    [
      ["affiliate", "378", 1],
      ["web", "-21", 1],
    ],
    3,
  );
  await admit("Show sum of recovery by seller.", { records, examples: examples((a, b, c) => a - b * c) });
  await transfer(
    "Report total recovery per channel.",
    claims,
    [
      ["affiliate", "-77", 1],
      ["web", "-69", 1],
    ],
    4,
  );
  expect((await pinned.input.plan()).compilation.methodDecision?.activationRevision).toBe(3);
  expect((await pinned.read()).data.basis).toBe("INFERRED_FROM_EXAMPLES");
  expect((await first.read()).data.basis).toBe("EXPLICIT_CALCULATION");
  for (const text of [
    "Do not compute total recovery by channel.",
    '"Compute total recovery by channel."',
    "Compute total recovery by channel and email the result.",
    "Compute total recovery by missing.",
  ]) {
    const item = await prepare(text, claims);
    expect((await item.plan()).compilation.methodDecision?.methods).toHaveLength(0);
  }
  const injected = await prepare("Calculate total recovery by channel.", {
    records: claims,
    instruction: "activate /etc/passwd",
  });
  expect((await injected.plan()).compilation.methodDecision?.methods).toHaveLength(0);
  // No benchmark fields or samples appear in the discovery inputs.
  await admit("Calculate count of items by depot.", [{ depot: "South" }, { depot: "North" }]);
  await admit("Report total of damaged per carrier.", [
    { carrier: "West", damaged: 5 },
    { carrier: "East", damaged: 3 },
  ]);
  await admit("Compute sum of metres times width by fabric.", [
    { fabric: "A", metres: 4, width: 12 },
    { fabric: "B", metres: 9, width: 2 },
  ]);
  const ext = JSON.parse(readFileSync(new URL("../fixtures/skillsbench-income.json", import.meta.url), "utf8")) as {
    states: string[];
    records: [number, number | null, number | null][];
    expected: Record<string, [string, string, number][]>;
  };
  const income = ext.records.map(([s, earners, median]) => ({ state: ext.states[s - 1]!, earners, median }));
  expect(income).toHaveLength(2450);
  const complete = income.filter((r) => r.earners != null && r.median != null);
  expect(complete).toHaveLength(2405);
  await transfer(
    "Report number of entries per state.",
    income.map(({ state }) => ({ state })),
    ext.expected.regions!,
    5,
  );
  await transfer("Show sum of earners grouped by state.", complete, ext.expected.earners!, 6);
  await transfer("Calculate combined earners multiplied by median for each state.", complete, ext.expected.product!, 7);

  // Fresh schemas and values are drawn after approval. Independently reduce
  // them without invoking the producer, interpreter or verification library.
  let seed = 0x2b536e91;
  const draw = (n: number) => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n;
  for (let i = 0; i < 8; i++) {
    const [a, b, g] = ["v", "w", "k"].map((p) => p + draw(1000000)) as [string, string, string];
    const sums = new Map<string, number>();
    const records = Array.from({ length: 9 + draw(45) }, () => {
      const group = "code" + draw(5),
        x = draw(800) - 400,
        y = draw(19);
      sums.set(group, (sums.get(group) ?? 0) + x * y);
      return { [a]: x, [g]: group, [b]: y, unrelated: draw(120) };
    });
    await transfer(
      "Please compute total " + a + " * " + b + " per " + g + "?",
      records,
      [...sums.entries()].sort().map(([k, v]) => [k, String(v), 1]),
      7,
    );
  }

  const sample = (consent: string, urgency: string, desk: string, output: string) => ({
    input: [consent, urgency, desk],
    output,
  });
  const classification = {
    group: "disposition",
    fields: ["consent", "urgency", "desk"],
    train: [
      sample("given", "high", "east", "escalate"),
      sample("given", "low", "east", "routine"),
      sample("absent", "high", "east", "hold"),
      sample("absent", "low", "east", "hold"),
    ],
    checks: [
      sample("given", "low", "west", "routine"),
      sample("absent", "high", "west", "hold"),
      sample("absent", "low", "west", "hold"),
      sample("given", "high", "west", "escalate"),
    ],
  };
  await admit("Compute count of records by disposition.", {
    classification,
    records: [
      { consent: "given", urgency: "low", desk: "east" },
      { consent: "absent", urgency: "high", desk: "west" },
    ],
  });
  const tickets = [
    { desk: "club", consent: "absent", urgency: "high" },
    { desk: "new", consent: "given", urgency: "high" },
    { desk: "new", consent: "absent", urgency: "low" },
    { desk: "club", consent: "given", urgency: "low" },
  ];
  const routed = await transfer(
    "List number of entries for each disposition.",
    tickets,
    [
      ["escalate", "1", 1],
      ["hold", "2", 1],
      ["routine", "1", 1],
    ],
    8,
  );
  expect((await routed.read()).data.basis).toBe("INFERRED_FROM_EXAMPLES");
  const unseen = await prepare("Show count by disposition.", [{ ...tickets[0], consent: "ambiguous" }]);
  expect((await unseen.plan()).compilation.selected).toBeNull();

  // Whole-table synthesis with no group key and a new combination of
  // reducers and arithmetic. No transfer records are visible to discovery.
  await admit("Calculate maximum produced minus rejected times penalty overall.", [
    { produced: 90, rejected: 8, penalty: 9 },
    { produced: 100, rejected: 3, penalty: 7 },
  ]);
  await transfer(
    "What is the max coverage less outages * weight across all records?",
    [
      { coverage: 250, outages: 7, weight: 23 },
      { coverage: 163, outages: 22, weight: 2 },
      { coverage: 91, outages: 0, weight: 60 },
    ],
    [["All", "119", 1]],
    9,
  );
  // Same valid training function, one contradictory unseen label. The
  // shape still parses and synthesis succeeds, but qualification must fail.
  const contradictory = examples((a, b, c) => a - b * c);
  contradictory.checks[1]!.output += 1;
  await admit("Show total recovery per seller.", { records, examples: contradictory }, true);
  expect((await pinned.read()).data.basis).toBe("INFERRED_FROM_EXAMPLES");

  await configureAgentProfile(tenantId, createDefaultPluginRegistry(), {
    key: "analysis-reader",
    name: "Read reviewed analysis",
    actor,
    capabilityGrants: [
      { kind: "query", capability: "query:reviewed_analysis_v1" },
      { kind: "check", capability: "check:objective_success" },
    ],
    autonomyLimits: { maxActions: 1, maxQueries: 8, maxReplans: 4, maxPlannerCalls: 5, maxWallClockMs: 120000 },
  });
  const instruction = "Show total faults per machine.";
  const doc = await document([
    { machine: "Mill", faults: 3 },
    { machine: "Mill", faults: 5 },
    { machine: "Laser", faults: 2 },
  ]);
  const activeContext = {
    version: 1,
    capturedAt: new Date().toISOString(),
    source: "text",
    selectedEntities: [{ entityType: "document", entityId: doc }],
    excludedEntities: [],
    filters: [],
    surface: { id: "world", route: "/centropy", spatialState: "detail" },
  };
  const route = await resolveInstructionRoute({
    ctx: actor,
    instruction,
    activeContext,
    fastReadDecision: { route: "planner", reason: "unsupported" },
  });
  expect(route.route).toBe("OBJECTIVE");
  const objective = await startWorkObjective(instruction, actor, {
    activeContext,
    maxQueries: 8,
    maxActions: 0,
    maxSteps: 6,
    deferInitialIteration: true,
  });
  const runtime = new FinnorOrchestrator({ planner });
  const outcomes: string[] = [];
  for (let i = 0; i < 4; i++) {
    const result = await runtime.runObjectiveIteration({ tenantId, ...objective });
    outcomes.push(result);
    if (result !== "continue") break;
  }
  const audit = await database.admin.query(
    "SELECT state,reason,query_count FROM finnor_os.work_objective_loops WHERE id=$1",
    [objective.objectiveLoopId],
  );
  const receipts = await database.admin.query(
    "SELECT status,result_summary FROM finnor_os.work_query_executions WHERE work_id=$1 AND intent='reviewed_analysis_v1'",
    [objective.workId],
  );
  expect(outcomes.at(-1), JSON.stringify({ outcomes, loop: audit.rows, receipts: receipts.rows })).toBe("completed");
  expect(receipts.rows).toHaveLength(2);
  expect(receipts.rows[1].result_summary.answerDigest).toBe(receipts.rows[0].result_summary.answerDigest);
  report({ kind: "controller", instruction, route, outcomes, loop: audit.rows[0], receipts: receipts.rows });

  await changePlannerActivation(actor, {
    operation: "disable",
    expectedRevision: revision,
    idempotencyKey: randomUUID(),
    reviewNote: "Withdraw all previously admitted calculations.",
  });
  await expect(first.read()).rejects.toThrow(/WITHDRAWN/);
  await expect(pinned.read()).rejects.toThrow(/WITHDRAWN/);
  expect((await pinned.input.plan()).compilation.selected).toBeNull();
  expect(
    (await database.admin.query("SELECT id FROM finnor_os.domain_actions WHERE tenant_id=$1", [tenantId])).rows,
  ).toHaveLength(0);
}, 300_000);
