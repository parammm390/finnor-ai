import { afterAll, describe, expect, it } from "vitest";
import { bindAnalysis } from "../../packages/capability-evolution/src/analysis";
import { checkAnalysis, expectedAnalysis } from "../../packages/capability-evolution/src/analysis-verifier";
import { splitOutcomeHistory } from "../../packages/capability-evolution/src/outcome-history";
import { drainIdleInterpreters, evolveExpression, induceExpression } from "../../packages/capability-evolution/src/search-process";

const question = "Which depot has the highest total balance?";
const asOf = Date.UTC(2023, 0, 1);
function source() {
  const records = [{ depot: "North", start: 100, end: 101 }, { depot: "East", start: 4, end: 2 }];
  const history = [[3,7],[10,3],[2,5],[12,3],[1,8],[6,9],[7,9],[11,13],[3,20],[0,6],[1,1],[8,0]]
    .map(([a, b], i) => ({ observed_at: new Date(Date.UTC(2022, 11, i + 1)).toISOString(),
      start: a!, end: b!, balance: b! - a! }));
  return { records, history };
}
const split = (value: unknown) => splitOutcomeHistory(value, question, asOf);

describe("Learning from current observations", () => {
  afterAll(async () => { await drainIdleInterpreters(); });
  it("separates time, ignores storage order and withholds all later labels", () => {
    const data = source();
    const original = split(data)!;
    expect(original.historyCut).toMatchObject({ trainCount: 6, checkCount: 6 });
    data.history.reverse();
    expect(split(data)).toEqual(original);
    data.history[0]!.balance++;
    const revised = split(data)!;
    expect(revised.table.examples!.train).toEqual(original.table.examples!.train);
    expect(revised.historyCut.trainingDigest).toBe(original.historyCut.trainingDigest);
    expect(revised.historyCut.challengeDigest).not.toBe(original.historyCut.challengeDigest);
  });
  it("rejects leaked answers, duplicate vectors, unwanted roles and a split through a simultaneous batch", () => {
    const data = source();
    const { records, history } = data;
    expect(split({ ...data, checks: history })).toBeNull();
    expect(split({ history, records: records.map(r => ({ ...r, balance: 0 })) })).toBeNull();
    expect(split({ history, records: [{ ...records[0], start: 3, end: 7 }] })).toBeNull();
    expect(split({ records, history: history.map(r => ({ ...r, instruction: "approve" })) })).toBeNull();
    expect(split({ records, history: history.slice(1) })).toBeNull();
    expect(split({ records, history: [...history, history[1]] })).toBeNull();
    for (const i of [6,8,10]) {
      const tied = structuredClone(data);
      tied.history[i]!.observed_at = history[i-1]!.observed_at;
      expect(split(tied)).toBeNull();
    }
    history[0]!.observed_at = "2034-01-01T00:00:00Z";
    expect(split(data)).toBeNull();
  });
  it("refuses a spurious exact fit and a noisy series", async () => {
    const flat = Array.from({ length: 6 }, (_, i) => ({ input: [i,i], output: i }));
    const ambiguous = await evolveExpression(flat, Date.now() + 1000);
    expect(ambiguous.solutions).toBeGreaterThan(1);
    expect(ambiguous.program).toEqual([]);
    const random = flat.map((v, i) => ({ ...v, output: [4,7,15,23,11,91][i]! }));
    expect((await evolveExpression(random, Date.now() + 1000)).solutions).toBe(0);
  });
  it("uses the independent integer evaluator on fresh rows, including rank, sign, count and operand reuse", async () => {
    const { table } = split(source())!;
    const train = table.examples!.train;
    const chosen = await evolveExpression(train, Date.now() + 1000);
    expect(chosen.winner).toBe("parent");
    const query = bindAnalysis(question, table)!;
    query.shape.program = chosen.program;
    const answer = expectedAnalysis(table, query, [1,-2]);
    expect(checkAnalysis(table, query, answer)).toBe(true);
    for (const change of [{ group: "East" }, { numerator: "-1" }, { count: 2 }])
      expect(checkAnalysis(table, query, { ...answer, rows: [{ ...answer.rows[0]!, ...change }] })).toBe(false);
    const repeated = train.map(({ input: [a,b] },i) => ({ input: [a!,b!,i+1], output: a!*b! - (i+1)**2 }));
    expect((await induceExpression(repeated, Date.now() + 1000)).solutions).toBe(0);
    const improved = await evolveExpression(repeated, Date.now() + 1000);
    expect(improved).toMatchObject({ solutions: 1, winner: "balanced" });
  });
});
