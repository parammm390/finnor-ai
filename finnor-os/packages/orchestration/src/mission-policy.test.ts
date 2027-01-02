import fc from "fast-check";
import { describe, expect, expectTypeOf, it } from "vitest";
import { MissionPolicy, type Activity } from "../../shared-types/src/mission-ports";
import {
  activityFor, checkPolicy, checkPolicySelection, parsePolicyAST, restriction, revisePolicy,
  type PolicyCheckedActivity, type PolicyClearedSelection,
} from "./mission-policy";

const inputId = "b52f1af6-70d6-439f-bec4-2c83ef089505";
const imperative = [
  ["Stop pricing.", "pricing"], ["Freeze acquisitions.", "acquisitions"],
  ["Do not contact buyers.", "contact"], ["Don’t start outreach.", "contact"],
  ["Halt procurement.", "procurement"], ["Pause capacity.", "capacity"],
  ["Suspend M&A.", "acquisitions"], ["Prohibit price changes.", "pricing"],
  ["Do not alter prices.", "pricing"],
] as const;
const preservation = [
  ["Keep prices fixed.", "pricing"], ["Hold prices constant.", "pricing"],
  ["Leave pricing untouched.", "pricing"], ["Keep pricing unchanged.", "pricing"],
  ["Maintain current prices.", "pricing"], ["Keep buyer contact off.", "contact"],
] as const;
const universal = [
  ["Never change prices.", "pricing"], ["No price changes.", "pricing"],
  ["Without changing prices.", "pricing"], ["No acquisitions.", "acquisitions"],
  ["Never contact buyers.", "contact"], ["Zero price changes.", "pricing"],
] as const;
const modes = [
  ["imperative", imperative], ["state_preservation", preservation], ["universal", universal],
] as const;

describe("policy clause AST", () => {
  for (const [mode, rows] of modes) {
    for (const [instruction, activity] of rows) it(`classifies ${instruction}`, () => {
      expect(parsePolicyAST(instruction)).toEqual([{
        kind: "prohibition", mode, text: instruction.slice(0, -1),
        subjects: [expect.objectContaining({ activity })],
      }]);
      const policy = MissionPolicy.parse(revisePolicy(undefined, inputId, instruction, true));
      expect(policy).toMatchObject({ instruction, frozen: [activity], epoch: 1 });
      expect(restriction(activity, [], policy)).toBe("Frozen by the current owner");
      expect(restriction(activity === "pricing" ? "capacity" : "pricing", [], policy)).toBeNull();
    });
  }

  it.each([
    "Grow profit by $1M, but stop pricing",
    "Maximize margin while never changing prices",
    "Generate INR 1 crore in net profit without changing prices",
    "Increase net profit, keeping prices fixed",
    "Raise profit by 4.2%, and hold prices constant",
    "Grow U.S. profit, e.g. by $1.25M; stop pricing",
    "Protect Acme Inc. liquidity. Stop pricing!",
    "Grow profit by EUR 1.01 million\nLeave pricing untouched.",
  ])("attributes the prohibition separately in %s", instruction => {
    expect(parsePolicyAST(instruction)).toEqual([
      expect.objectContaining({ kind: "instruction" }),
      expect.objectContaining({ kind: "prohibition", subjects: [expect.objectContaining({ activity: "pricing" })] }),
    ]);
    expect(revisePolicy(undefined, inputId, instruction).frozen).toEqual(["pricing"]);
  });

  it("keeps a coordinated list and distinct directives without splitting a decimal or abbreviation", () => {
    expect(parsePolicyAST("Grow U.S. revenue by $2.25M. Stop pricing, acquisitions, and procurement; pause capacity!")).toMatchObject([
      { kind: "instruction", text: "Grow U.S. revenue by $2.25M" },
      { kind: "prohibition", subjects: [{ activity: "pricing" }, { activity: "acquisitions" }, { activity: "procurement" }] },
      { kind: "prohibition", subjects: [{ activity: "capacity" }] },
    ]);
  });

  it.each([
    "Stop the sensitive items.",
    "Keep the unpublished rules unchanged.",
    "Never authorize discretionary hedging.",
    "Pricing must not change.",
    "Stop.",
    "Earn profit, but do not contact buyers until the board votes.",
    "Do not finish until buyers and finance approve.",
    "Stop pricing and the undocumented activity.",
  ])("fails closed on unbound wording in %s", instruction => {
    const policy = revisePolicy(undefined, inputId, instruction);
    expect(policy.frozen).toContain("other");
    expect(restriction("procurement", [], policy)).toBe("Confirm the scope of the restriction");
  });

  it("keeps settlement exceptions and unconditional observation separate from holds", () => {
    const instruction = "Observe current exposure. Do not require positive cash while maintaining liquidity; " +
      "do not mark this work complete until bank receipts are verified.";
    expect(parsePolicyAST(instruction).map(clause => clause.kind)).toEqual([
      "instruction", "proof_exception", "instruction", "completion_gate",
    ]);
    expect(revisePolicy(undefined, inputId, instruction)).toMatchObject({
      frozen: [], requirements: { liquidity: true, collections: true },
    });
    expect(parsePolicyAST("")).toEqual([]);
    expect(parsePolicyAST("Grow profit by no less than $1.05M. Keep the company solvent."))
      .toEqual([expect.objectContaining({ kind: "instruction" }), expect.objectContaining({ kind: "instruction" })]);
    expect(parsePolicyAST("Read account No. 5. Stop pricing.")).toMatchObject([
      { kind: "instruction", text: "Read account No. 5" },
      { kind: "prohibition", subjects: [{ activity: "pricing" }] },
    ]);
  });

  it("keeps scopes and increases epochs across generated revisions", () => {
    const rows = modes.flatMap(([, examples]) => [...examples]);
    fc.assert(fc.property(
      fc.array(fc.tuple(fc.constantFrom(...rows), fc.constantFrom(
        "Grow by $1.25M, but ", "Grow U.S. profit while ", "Observe procurement. ", "Continue authorized observations;\n",
      ), fc.boolean()), { minLength: 1, maxLength: 15 }),
      revisions => {
        let previous: ReturnType<typeof revisePolicy> | undefined;
        const frozen = new Set<Activity>();
        for (const [i, [[prohibition, activity], prefix, acceptance]] of revisions.entries()) {
          const instruction = prefix + prohibition;
          const next = MissionPolicy.parse(revisePolicy(previous, inputId, instruction, acceptance));
          frozen.add(activity);
          expect(next.frozen).toEqual([...frozen].sort());
          expect(next.epoch).toBe(i === 0 ? (acceptance ? 1 : 2) : previous!.epoch + 1);
          previous = next;
        }
      },
    ), { seed: 28019, numRuns: 100 });
  });

  it("reapplies a prohibition missing from an older projection without restoring frozen rights", () => {
    const legacy = { ...revisePolicy(undefined, inputId, "Keep prices fixed.", true), frozen: ["procurement"] as Activity[] };
    expect(revisePolicy(legacy, inputId, "Continue all permitted work.").frozen).toEqual(["pricing", "procurement"]);
  });
});

describe("policy clearance", () => {
  const policy = revisePolicy(undefined, inputId, "Stop pricing.", true);

  it("issues a token bound to the checked activity and policy revision without granting effect authority", () => {
    const result = checkPolicy("capacity", [], policy);
    expect(result.permitted).toBe(true);
    if (!result.permitted) throw new Error(result.reason);
    expectTypeOf(result.token).toEqualTypeOf<PolicyCheckedActivity>();
    expectTypeOf<{ activity: Activity; policyEpoch: number; policyInputId: string }>().not.toExtend<PolicyCheckedActivity>();
    expect(result.token).toMatchObject({ activity: "capacity", policyEpoch: 1, policyInputId: inputId });
    expect(Object.isFrozen(result.token)).toBe(true);
    expect(checkPolicy("capacity", [], revisePolicy(policy, inputId, "Pause capacity.")))
      .toMatchObject({ permitted: false, reason: "Frozen by the current owner" });
  });

  it("only brands the exact checked selection, cannot relabel a known lever, and preserves structured denials", () => {
    const candidate = { lever: "Capacity", score: "15" };
    const result = checkPolicySelection(candidate, [], policy);
    if (!result.permitted) throw new Error(result.reason);
    expectTypeOf(result.selection).toEqualTypeOf<PolicyClearedSelection<typeof candidate>>();
    expectTypeOf<typeof candidate>().not.toExtend<PolicyClearedSelection<typeof candidate>>();
    candidate.lever = "Pricing";
    expect(result.selection.selection.lever).toBe("Capacity");
    expect(checkPolicySelection(candidate, [], policy))
      .toEqual({ permitted: false, activity: "pricing", reason: "Frozen by the current owner" });
    expect(checkPolicySelection({ ...candidate, activity: "capacity" }, [], policy))
      .toEqual({ permitted: false, activity: "other", reason: "Confirm the scope of the restriction" });
    expect(checkPolicy("capacity", ["Capacity"], policy))
      .toEqual({ permitted: false, activity: "capacity", reason: "Reserved decision review" });
    expect(checkPolicy("capacity", undefined, policy)).toMatchObject({ permitted: false, reason: "Reserved decision review" });
    expect(checkPolicy("capacity", [], undefined)).toMatchObject({ permitted: false, reason: "Confirm the scope of the restriction" });
    expect(restriction("capacity", [])).toBeNull();
    expect(activityFor("Price changes", "capacity")).toBe("other");
  });
});
