import { describe, expect, it } from "vitest";
import { parseObjectiveModelJson } from "@finnor/orchestration";
import { InvalidPlannerOutputError, readPlannerJson } from "../../packages/orchestration/src/model-json";

it("makes one replacement request when the plan is malformed", async () => {
  const attempts: boolean[] = [];
  const plan = { candidates: [{ version: 1 }] };
  await expect(readPlannerJson(async retry => {
    attempts.push(retry);
    return retry ? `\`\`\`json\n${JSON.stringify(plan)}\n\`\`\`` : "{\ncandidates: []}";
  })).resolves.toEqual(plan);
  expect(attempts).toEqual([false, true]);
});

it("ends after the single replacement remains malformed", async () => {
  const attempts: boolean[] = [];
  await expect(readPlannerJson(async retry => {
    attempts.push(retry);
    return "{\ncandidates: []}";
  })).rejects.toBeInstanceOf(InvalidPlannerOutputError);
  expect(attempts).toEqual([false, true]);
});

describe("objective model JSON boundary", () => {
  it("accepts one JSON decision with provider prose or a markdown fence", () => {
    const decision = { kind: "complete", outcome: { observed: true }, reason: "Canonical state is sufficient." };
    expect(parseObjectiveModelJson(`Here is the bounded decision:\n${JSON.stringify(decision)}\nNo action was taken.`)).toEqual(decision);
    expect(parseObjectiveModelJson(`\`\`\`json\n${JSON.stringify(decision)}\n\`\`\``)).toEqual(decision);
  });

  it("rejects multiple JSON decisions and malformed JSON", () => {
    expect(() => parseObjectiveModelJson('{"kind":"complete"}\n{"kind":"action"}')).toThrow(/more than one JSON value/);
    expect(() => parseObjectiveModelJson("not json at all")).toThrow();
  });
});
