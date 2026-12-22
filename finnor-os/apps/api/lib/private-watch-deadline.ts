import { requestedDeadline } from "../../../packages/orchestration/src/delegated-work";

const weekdays = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const day = 86_400_000;

// Only a plain watch subject may inherit the ordinary objective budget.
// An unrecognised time expression is not permission to use seven days.
export function isUnboundedWatch(watch: string) {
  return /^watch +[\p{L}][\p{L} ’'-]*$/iu.test(watch.trim())
    && !/\b(?:until|till|through|thru|by|before|after|from|between|to|for|within|on|at|ending|expires?|today|tomorrow|tonight|next|this week|later|weekend|eod|cob|midnight|noon|hours?|minutes?|days?|weeks?|months?|mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\b/i.test(watch);
}

export function privateWatchDeadline(watch: string, timeZone: string | undefined, acceptedAt: Date): Date | undefined {
  const duration = /^(watch .+?) for (?:the )?(?:next |coming )?[1-9]\d{0,3}[ -](?:hours?|days?|weeks?)$/i.exec(watch.trim().replace(/ +/g, " "));
  if (duration && isUnboundedWatch(duration[1]!) && Number.isFinite(+acceptedAt)) return requestedDeadline(watch, acceptedAt);
  const cutoff = /^watch (.+) until (sunday|monday|tuesday|wednesday|thursday|friday|saturday)$/i.exec(watch.trim().replace(/ +/g, " "));
  if (!cutoff || !timeZone || !Number.isFinite(+acceptedAt)) return;
  const subject = cutoff[1]!;
  // An ID is only unambiguous with a record label and an explicit cutoff.
  const record = /^(?:the )?(?:invoice|(?:work |procurement )?order) [0-9]+$/i.test(subject);
  if (!record && (!isUnboundedWatch("Watch " + subject) || /\bnot$/i.test(subject))) return;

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
