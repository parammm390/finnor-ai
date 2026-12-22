import { describe, expect, it } from "vitest";
import { privateWatchDeadline } from "../../apps/api/lib/private-watch-deadline";

describe("private watch weekday deadlines", () => {
  it.each([
    ["Sunday", "2026-04-06"], ["Monday", "2026-04-07"], ["Tuesday", "2026-04-08"],
    ["Wednesday", "2026-04-02"], ["Thursday", "2026-04-03"], ["Friday", "2026-04-04"],
    ["Saturday", "2026-04-05"],
  ])("expires after %s, using today if it matches", (weekday, nextDate) => {
    expect(privateWatchDeadline(`Watch the waiver until ${weekday}`, "UTC", new Date("2026-04-01T18:00Z")))
      .toEqual(new Date(`${nextDate}T00:00Z`));
  });

  it("uses the viewer's local day rather than the UTC day", () => {
    expect(privateWatchDeadline("Watch the waiver until Thursday", "Asia/Kolkata", new Date("2026-04-01T21:00Z")))
      .toEqual(new Date("2026-04-02T18:30Z"));
  });

  it.each(["Watch the waiver until  Thursday", "Watch  the waiver   until Thursday",
    " \tWatch the waiver until Thursday  \t",
  ])("resolves a weekday with extra whitespace: %j", watch => {
    expect(privateWatchDeadline(watch, "UTC", new Date("2026-04-01T18:00Z")))
      .toEqual(new Date("2026-04-03T00:00Z"));
  });

  it("uses the offset at the end of the named day across DST", () => {
    expect(privateWatchDeadline("Watch the waiver until Sunday", "America/New_York", new Date("2026-03-08T06:00Z")))
      .toEqual(new Date("2026-03-09T04:00Z"));
  });

  it.each(["Watch the waiver", "Watch the waiver until next Thursday", "Watch the waiver until Thursday or Friday",
    "Watch the waiver until Wednesday until Thursday", "Watch the waiver not until Thursday",
    "Watch the waiver until\tThursday",
  ])("leaves the existing default for %s", watch => {
    expect(privateWatchDeadline(watch, "UTC", new Date("2026-04-01T18:00Z"))).toBeUndefined();
  });

  it.each([undefined, "Unknown/Zone"])("does not guess when the timezone is %s", timeZone => {
    expect(privateWatchDeadline("Watch the waiver until Thursday", timeZone, new Date("2026-04-01T18:00Z"))).toBeUndefined();
  });
});

it("shares the accepted duration with private drafting and refuses mixed cutoffs", () => {
  const accepted = new Date("2026-11-01T12:00:00Z");
  expect(privateWatchDeadline("Watch the waiver for the next 13 weeks", "Asia/Kolkata", accepted)?.toISOString()).toBe("2027-01-31T12:00:00.000Z");
  expect(privateWatchDeadline("Watch the waiver until Friday for 13 weeks", "UTC", accepted)).toBeUndefined();
});
