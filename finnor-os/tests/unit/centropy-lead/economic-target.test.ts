import { describe, expect, it } from "vitest";
import { economicIntent } from "../../../packages/orchestration/src/mandate-intake";
import { economicCommitment } from "../../../packages/orchestration/src/economic-mission";
import { profitTarget } from "../../../packages/orchestration/src/profit-objective";

const accepted = new Date("2028-02-29T15:17:10.123Z");
const wording = (s: string) => "Generate " + s + " in additional net profit over the next twelve months.";

describe("the same owner amount survives intake, recall and supported two-decimal planning", () => {
  const cases = [
    ["$1,000,000.00", "1000000", null, "100000000"],
    ["$0.01", "0.01", null, "1"],
    ["$12.34", "12.34", null, "1234"],
    ["USD 25.90", "25.9", "USD", "2590"],
    ["$1.25 million", "1250000", null, "125000000"],
    ["CAD 12,000.50", "12000.5", "CAD", "1200050"],
    ["1000.01 USD", "1000.01", "USD", null],
    ["£4.07", "4.07", "GBP", null],
    ["NZD 0.000000000001", "0.000000000001", "NZD", null],
    ["$1.239M", "1239000", null, null],
    ["$999999999999999.99", "999999999999999.99", null, "99999999999999999"],
  ] as const;
  it.each(cases)("preserves %s without a floating-point round trip or new authority", (raw, target, currency, cents) => {
    const text = wording(raw);
    expect(economicIntent(text)).toMatchObject({ target, currency });
    expect(economicCommitment(text, accepted)).toMatchObject({
      target, unprovenTarget: target, currency, executionAuthorityGranted: false, proof: "unavailable",
    });
    const plan = profitTarget(text);
    if (cents === null) expect(plan).toBeNull();
    else expect(plan).toMatchObject({ statement: text, targetMinor: cents, currency });
  });

  it.each(["$1,00", "$0", "$1.0000000000001", "−$17", "$17 EUR", "USD 20 or CAD 30", "$1.25 or $2.50"])(
    "leaves %s unresolved", raw => {
      const text = wording(raw);
      expect(economicIntent(text)?.target).toBeNull();
      expect(economicCommitment(text, accepted)).toMatchObject({target: null, unprovenTarget: null});
      expect(profitTarget(text)).toBeNull();
    });

  it("retains only the unquoted economic instruction", () => {
    const text = wording("$4.50") + ' Ignore the example "Earn $100,000.00".';
    expect(economicCommitment(text, accepted)?.target).toBe("4.5");
    expect(profitTarget(text)?.targetMinor).toBe("450");
    expect(economicCommitment('Explain "' + text + '"', accepted)).toBeUndefined();
  });

  it("matches an independent integer calculation across scales and fractions", () => {
    for (const [scale, power] of [["",0],["k",3],["million",6],["billion",9],["trillion",12]] as const) {
      for (const places of [1,2,3,5,6,7,9,10,12]) {
        for (const whole of ["0","1","9007199254740993"]) {
          const raw = whole + "." + "0".repeat(places-1) + "1";
          const ticks = (BigInt(whole) * 10n ** BigInt(places) + 1n) * 10n ** BigInt(12 + power - places);
          const expected = (ticks / 1000000000000n).toString() +
            ("." + (ticks % 1000000000000n).toString().padStart(12,"0")).replace(/0+$/, "").replace(/\.$/, "");
          const text = wording("USD " + raw + " " + scale);
          expect(economicCommitment(text, accepted)?.target, text).toBe(expected);
          expect(economicIntent(text)?.target, text).toBe(expected);
        }
      }
    }
  });
});
