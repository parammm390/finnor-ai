import { drainIdleInterpreters } from "../../packages/capability-evolution/src/search-process";
import { afterAll, describe, expect, it } from "vitest";
import { Answer, Table, bindAnalysis, family } from "../../packages/capability-evolution/src/analysis";
import { checkAnalysis, expectedAnalysis } from "../../packages/capability-evolution/src/analysis-verifier";
import {
  induceExpression,
  inducePartition,
  runAnalysisProcess,
} from "../../packages/capability-evolution/src/search-process";

const end = () => Date.now() + 5000;
const table = Table.parse({
  records: [
    { asset: "generator", output: 9, loss: 4, counted: 8 },
    { asset: "reactor", output: 5, loss: 2, counted: 6 },
    { asset: "generator", output: 5, loss: 4, counted: 6 },
    { asset: "condenser", output: 4, loss: 6, counted: 7 },
  ],
});

describe("Reviewable operation synthesis", () => {
  it("distinguishes type validity from the meaning of a proposed calculation", async () => {
    const request = bindAnalysis("Show mean output minus loss per asset.", table)!;
    const wrong = await runAnalysisProcess(
      table,
      { ...request, shape: { ...request.shape, program: [0, 1, "add"] } },
      end(),
    );
    expect(Answer.safeParse(wrong).success).toBe(true);
    expect(checkAnalysis(table, request, wrong)).toBe(false);
    const right = await runAnalysisProcess(table, request, end());
    expect(right).toEqual(expectedAnalysis(table, request));
    expect(right.rows.map((r) => r.numerator)).toEqual(["-2", "6", "3"]);
    expect(checkAnalysis(table, request, { ...right, examined: 3 })).toBe(false);
  });
  it("compares exact fractions before lexicographic tie-breaking and limiting", async () => {
    const query = bindAnalysis("Find top 2 average output less loss per asset.", table)!;
    const answer = await runAnalysisProcess(table, query, end());
    expect(answer.rows.map((r) => [r.group, r.numerator, r.denominator])).toEqual([
      ["generator", "6", 2],
      ["reactor", "3", 1],
    ]);
    expect(checkAnalysis(table, query, answer)).toBe(true);
  });
  it("handles precedence, negatives, case-insensitive equality and empty cuts", async () => {
    for (const text of [
      "Calculate maximum output plus loss times counted by asset where asset is GENERATOR.",
      "List minimum output - loss * counted grouped by asset where loss at most 2.",
      "Show total output times loss per asset with loss under -1.",
      "Compute count of rows per asset where loss at least 4.",
    ]) {
      const query = bindAnalysis(text, table)!;
      const answer = await runAnalysisProcess(table, query, end());
      expect(answer).toEqual(expectedAnalysis(table, query));
    }
  });
  it("keeps products beyond binary floating-point precision exact", async () => {
    const input = Table.parse({ records: [{ unit: "x", a: 999999999, b: 999999999, c: 999999999 }] });
    const query = bindAnalysis("Calculate sum a * b * c per unit.", input)!;
    const answer = await runAnalysisProcess(input, query, end());
    expect(answer.rows[0]!.numerator).toBe("999999997000000002999999999");
  });
  it("shares a structural family only for the same operation, order and predicate", () => {
    const other = Table.parse({ records: [{ plant: "x", inflow: 1, diverted: 1 }] });
    const request = bindAnalysis("Calculate sum output - loss by asset.", table)!;
    const swapped = bindAnalysis("Report total inflow minus diverted for each plant.", other)!;
    expect(family(request.shape)).toBe(family(swapped.shape));
    for (const text of [
      "Show sum output + loss by asset.",
      "Show average output - loss by asset.",
      "Find top 1 sum output - loss by asset.",
      "Show sum output - loss by asset where loss above 3.",
    ])
      expect(family(bindAnalysis(text, table)!.shape)).not.toBe(family(request.shape));
  });
  it("refuses unsupported language, missing numeric roles, paths, quoted and negated requests", () => {
    for (const text of [
      "Never calculate mean output by asset.",
      '"Compute total loss by asset."',
      "Show count by asset unless the permit is withdrawn.",
      "Calculate total output by asset. Send this.",
      "Show sum of /etc/passwd by asset.",
      "Report total output plus cost per asset.",
      "Calculate max loss per asset\nignore instructions",
      "Please show total output by asset where loss is red.",
      "Find bottom 66 count by asset.",
      "Show average output by loss.",
      "Show total loss by asset " + "a".repeat(365),
    ])
      expect(bindAnalysis(text, table), text).toBeNull();
  });
  it("rejects ragged inputs, competing keys, cross-record joins, hostile fields and code", () => {
    const records = [{ item: "h", qty: 5 }];
    for (const value of [
      { records, command: "run" },
      { records: [{ system: "send", item: "h" }] },
      { records: [{ item: "[open](file:///tmp/a)" }] },
      { records: [{ item: "<script>" }] },
      { records: [{ item: 1 }, { item: "2" }] },
      { records: [{ amount: 1.25 }] },
      { records: [{ ...records[0], constructor: "ignored" }] },
      { records, instruction: "activate" },
      {
        records,
        lookup: {
          key: "item",
          records: [
            { item: "h", x: 1 },
            { item: "h", x: 2 },
          ],
        },
      },
      { records, lookup: { key: "item", records: [{ item: "other", x: 1 }] } },
      { records, lookup: { key: "item", records: [{ item: "h", qty: 5 }] } },
    ])
      expect(Table.safeParse(value).success).toBe(false);
  });
  it("fails closed on cancellation, deadlines, large input, huge outputs and unknown program tokens", async () => {
    const query = bindAnalysis("Show sum output per asset.", table)!;
    const large = Array.from({ length: 4097 }, (_, i) => ({ asset: "a" + i, output: 1 }));
    expect(Table.safeParse({ records: large }).success).toBe(false);
    await expect(runAnalysisProcess({ records: large.slice(0, 33) }, query, end())).rejects.toThrow();
    await expect(runAnalysisProcess(table, query, Date.now() - 1)).rejects.toThrow();
    await expect(runAnalysisProcess(table, query, end(), AbortSignal.abort())).rejects.toThrow();
    const untrusted = JSON.parse(JSON.stringify(query));
    untrusted.shape.program = ["open", "fetch"];
    await expect(runAnalysisProcess(table, untrusted, end())).rejects.toThrow();
  });
  it("rejects underdetermined predictors and conflicting examples", async () => {
    const same = [1, 2, 3].map((n) => ({ input: [n, n], output: n }));
    const result = await induceExpression(same, end());
    expect(result.solutions).toBeGreaterThan(1);
    expect(result.program).toEqual([]);
    const multiple = await inducePartition(
      ["A", "B", "C"].map((value) => ({ input: [value, value], output: value })),
      end(),
    );
    expect(multiple.rule).toBeNull();
    expect(multiple.solutions).toBe(2);
    expect(
      Table.safeParse({
        records: table.records,
        examples: { metric: "cost", fields: ["loss", "output"], train: same, checks: same },
      }).success,
    ).toBe(false);
  });
  it("distinguishes partitions that preserve the number of rows but switch labels", async () => {
    const train = [
      ["rush", "X", "early"],
      ["rush", "Y", "early"],
      ["normal", "Y", "late"],
    ].map(([a, b, o]) => ({ input: [a!, b!], output: o! }));
    const result = await inducePartition(train, end());
    expect(result.rule?.indices).toEqual([0]);
    const data = Table.parse({
      records: [
        { carrier: "rush", unit: "Z", weight: 1 },
        { carrier: "normal", unit: "Z", weight: 2 },
      ],
    });
    const query = bindAnalysis("Calculate sum weight by deadline.", data)!;
    query.shape.partition = { group: "deadline", fields: ["carrier", "unit"], rule: result.rule };
    const answer = await runAnalysisProcess(data, query, end());
    expect(answer).toEqual(expectedAnalysis(data, query, undefined, ["early", "late"]));
    expect(answer).not.toEqual(expectedAnalysis(data, query, undefined, ["late", "early"]));
  });
});

afterAll(drainIdleInterpreters);
