const weekdays = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const day = 86_400_000;

export function privateWatchDeadline(watch: string, timeZone: string | undefined, acceptedAt: Date): Date | undefined {
  const cutoff = /^watch (.+) until (sunday|monday|tuesday|wednesday|thursday|friday|saturday)$/i.exec(watch.trim().replace(/ +/g, " "));
  if (!cutoff || /\buntil\b|\bnot$/i.test(cutoff[1]!) || !timeZone || !Number.isFinite(+acceptedAt)) return;

  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat("en", { timeZone, year: "numeric", month: "numeric", day: "numeric" });
  } catch {
    return;
  }
  const localDate = (instant: number) => {
    const parts = format.formatToParts(instant);
    const get = (type: string) => Number(parts.find(part => part.type === type)?.value);
    return Date.UTC(get("year"), get("month") - 1, get("day"));
  };
  const today = localDate(+acceptedAt);
  const daysAhead = (weekdays.indexOf(cutoff[2]!.toLowerCase()) - new Date(today).getUTCDay() + 7) % 7;
  // The named local day is inclusive; expire at the first instant after it.
  const nextDate = today + (daysAhead + 1) * day;
  let lower = Math.max(+acceptedAt, nextDate - day);
  let upper = nextDate + day;
  while (upper - lower > 1) {
    const mid = Math.floor((lower + upper) / 2);
    if (localDate(mid) < nextDate) lower = mid;
    else upper = mid;
  }
  return new Date(upper);
}
