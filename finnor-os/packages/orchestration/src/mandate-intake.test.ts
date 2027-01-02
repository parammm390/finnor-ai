import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { economicCommitment, isEconomicDelegation } from "./economic-mission";
import { economicIntent, parseCommandersIntent, readMandateAmount } from "./mandate-intake";

const accepted = new Date("2028-02-29T15:17:10.123Z");
const instruction = (amount: string) => `Generate ${amount} in additional net profit over the next twelve months.`;

describe("commander's economic target", () => {
  it.each([
    ["INR 1 crore", "10000000", "INR"],
    ["INR 25 lakh", "2500000", "INR"],
    ["1 crore 25 lakh INR", "12500000", "INR"],
    ["INR 1 crore 25 lakh", "12500000", "INR"],
    ["2 million and 125 thousand USD", "2125000", "USD"],
    ["₹1,00,00,000", "10000000", "INR"],
    ["₹25 00 000.50", "2500000.5", "INR"],
    ["1 000 000", "1000000", null],
    ["USD 1 000 000.01", "1000000.01", "USD"],
    ["₹ one crore", "10000000", "INR"],
    ["twenty-five lakhs INR", "2500000", "INR"],
    ["twenty-five lacs INR", "2500000", "INR"],
    ["INR five hundred thousand", "500000", "INR"],
    ["INR two crores and one lakh", "20100000", "INR"],
    ["£two million", "2000000", "GBP"],
    ["€ one hundred and twenty-five", "125", "EUR"],
    ["CAD 125", "125", "CAD"],
    ["AUD 125", "125", "AUD"],
    ["NZD 125", "125", "NZD"],
    ["GBP 125", "125", "GBP"],
    ["EUR 125", "125", "EUR"],
    ["JPY 125", "125", "JPY"],
    ["CHF 125", "125", "CHF"],
    ["a million-dollar", "1000000", null],
  ])("keeps %s identical in accepted intent and recall", (raw, target, currency) => {
    const text = instruction(raw);
    expect(isEconomicDelegation(text)).toBe(true);
    expect(economicIntent(text)).toMatchObject({ target, currency, metric: "incremental_net_profit", months: 12 });
    expect(economicCommitment(text, accepted)).toMatchObject({
      target, currency, metric: "incremental_net_profit", executionAuthorityGranted: false,
      period: { kind: "rolling_months", start: accepted.toISOString(), endExclusive: "2029-02-28T15:17:10.123Z" },
    });
  });

  it.each(["₹", "€", "£", "USD "])("accepts a leading denomination %s", marker => {
    expect(economicIntent(`${marker}12 in additional net profit`)?.target).toBe("12");
  });

  it.each(["USD ₹1", "EUR $1", "£1 INR", "$1 CHF", "USD 1 or INR 2", "USD 1, 00", "₹1 00 0000",
    "INR -1 crore", "USD 1.0000000000001", "INR twenty twenty lakh", "INR 0", "USD 1 or 2"])(
    "does not turn %s into a valid prefix amount", raw => {
      expect(economicIntent(instruction(raw))?.target).toBeNull();
      expect(economicCommitment(instruction(raw), accepted)?.target).toBeNull();
    });

  it("preserves the metric when the amount separates it from the modifier", () => {
    expect(economicCommitment("Generate additional INR 25 lakh in net profit", accepted)).toMatchObject({
      target: "2500000", metric: "incremental_net_profit", currency: "INR",
    });
  });

  it("agrees with independently generated decimal amounts beyond binary's exact integer range", () => {
    const units = [["k", 3], ["thousand", 3], ["lakh", 5], ["lakhs", 5], ["lac", 5], ["lacs", 5],
      ["m", 6], ["million", 6], ["crore", 7], ["crores", 7], ["cr", 7], ["b", 9], ["bn", 9],
      ["billion", 9], ["t", 12], ["trillion", 12]] as const;
    const seed = 28016;
    fc.assert(fc.property(
      fc.bigInt({ min: 9007199254740993n, max: 10n ** 25n }),
      fc.bigInt({ min: 0n, max: 999999999999n }),
      fc.constantFrom(...units),
      fc.constantFrom(",", " "),
      fc.boolean(),
      (integer, fraction, [scale, power], separator, indian) => {
        const head = integer.toString().slice(0, -3);
        const groupedHead = indian ? head.replace(/\B(?=(?:\d{2})+$)/g, separator)
          : head.replace(/\B(?=(?:\d{3})+$)/g, separator);
        const grouped = groupedHead + separator + integer.toString().slice(-3);
        const digits = fraction.toString().padStart(12, "0");
        const end = digits.slice(power).replace(/0+$/, "");
        const expected = (integer * 10n ** BigInt(power) + BigInt(digits.slice(0, power))).toString() + (end ? "." + end : "");
        const text = instruction(`INR ${grouped}.${digits} ${scale}`);
        expect(economicIntent(text)?.target).toBe(expected);
        expect(economicCommitment(text, accepted)?.target).toBe(expected);
      },
    ), { seed, numRuns: 250 });
  });

  it("expresses known currency minor units without rounding or guessing a dollar denomination", () => {
    expect(readMandateAmount("INR 1 crore").minorUnits).toBe("1000000000");
    expect(readMandateAmount("JPY 77").minorUnits).toBe("77");
    expect(readMandateAmount("JPY 77.5")).toMatchObject({ target: "77.5", minorUnits: null });
    expect(readMandateAmount("$77.50")).toMatchObject({ target: "77.5", currency: null, minorUnits: null });
  });

  it("keeps an empty or explanatory instruction out of mandate intake", () => {
    expect(readMandateAmount("")).toMatchObject({ target: null, currency: null, mentioned: false });
    expect(parseCommandersIntent("")).toBeNull();
    expect(parseCommandersIntent('Explain "Generate INR 1 crore in additional net profit."')).toBeNull();
  });

  it.each(["10%", "10 percent", "10 bps", "10×", "10x"])("does not convert %s into an absolute cash amount", value => {
    const text = `increase net profit by ${value}`;
    expect(readMandateAmount(text)).toMatchObject({ mentioned: false, target: null });
    expect(readMandateAmount(text + " (reporting currency: USD)")).toMatchObject({
      mentioned: false, target: null, currency: "USD", minorUnits: null,
    });
    if (value === "10×" || value === "10x") expect(economicIntent(text)).toMatchObject({ target: null, multiple: "10" });
  });

  it("does not open a mandate for a forecast or count its denomination as an amount", () => {
    const text = "Generate a USD revenue forecast against our target";
    expect(readMandateAmount(text)).toMatchObject({ mentioned: false, currency: "USD", target: null });
    expect(economicIntent(text)).toBeNull();
    expect(economicCommitment(text, accepted)).toBeUndefined();
    expect(economicIntent("Generate a USD net profit forecast against our USD 100 target")).toBeNull();
    expect(economicIntent("Generate a $2M net profit forecast")).toBeNull();
    expect(economicIntent("Generate USD 2M net profit forecast")).toBeNull();
  });

  it.each([
    "increase net profit by 10% on a USD 20 million baseline",
    "increase net profit by 10% from a $20M base",
    "increase net profit by 10% on current revenue of USD 20 million",
    "increase net profit by 10% against existing annual revenue of USD 20 million",
  ])("leaves the cash target unresolved for %s", text => {
    expect(readMandateAmount(text)).toMatchObject({ mentioned: false, target: null, minorUnits: null });
    expect(economicIntent(text)).toMatchObject({ metric: "incremental_net_profit", target: null });
    expect(parseCommandersIntent(text)?.pausedSlices).toContain("amount");
  });

  it("separates an explicit increment from its base", () => {
    expect(economicIntent("Increase net profit by USD 2 million from a USD 20 million base"))
      .toMatchObject({ target: "2000000", currency: "USD" });
  });

  it.each(["subscribers", "users", "customers", "units", "employees", "seats", "widgets", "in-person subscribers"])(
    "does not add a separate count of %s to a cash amount", noun => {
      expect(readMandateAmount(`USD 2 million and 125 thousand ${noun}`)).toMatchObject({ target: "2000000", currency: "USD" });
    },
  );

  it("combines descending monetary scales but rejects an ascending compound", () => {
    expect(readMandateAmount("USD 2 million 500 thousand")).toMatchObject({ target: "2500000", currency: "USD" });
    expect(readMandateAmount("USD 500 thousand 2 million").target).toBeNull();
  });

  it("keeps the profit mandate when progress reporting is a secondary request", () => {
    expect(economicIntent("Generate a USD 2M net profit and report progress quarterly"))
      .toMatchObject({ target: "2000000", currency: "USD", metric: "incremental_net_profit" });
  });

  it("pauses only the affected slice and keeps the policy epoch and exclusions separate from authority", () => {
    const raw = "  " + instruction("EUR $1M") + "  ";
    expect(parseCommandersIntent(raw, { policy: { epoch: 7, frozen: ["pricing"], requirements: undefined } })).toMatchObject({
      rawInstruction: raw, normalizedAmount: "1000000", currency: null, metric: "incremental_net_profit",
      horizon: { horizon: "rolling_months", months: 12 }, pausedSlices: ["currency"], exclusions: ["pricing"],
      revisionEpoch: 7, authority: { executionAuthorityGranted: false },
    });
    expect(parseCommandersIntent(instruction("INR 1 crore") + " Finish only after the board votes.")?.pausedSlices).toEqual(["requirements"]);
    expect(parseCommandersIntent(instruction("INR 1 crore") + " Or over the next six months.")?.pausedSlices).toEqual(["horizon"]);
    expect(parseCommandersIntent(instruction("INR 1 crore"), { policy: { epoch: 8, frozen: ["other"], requirements: undefined } })?.pausedSlices).toEqual(["exclusions"]);
  });
});
