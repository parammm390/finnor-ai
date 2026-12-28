import { z } from "zod";
import { Example, Schedule, Subject, type Terms } from "./planner-skills";

export const MethodOutput = z.object({
  subjectRef: Subject, title: z.string().min(3).max(180), schedule: Schedule.nullable(),
}).strict();

/** Independent inverse check. Reconstruct each original, unordered row from
 * the claimed schedule. Never use the candidate's indexes, scale or offsets. */
export function matchesSource(source: Terms, claimed: Schedule) {
  if (source.rows.length !== claimed.length) return false;
  const remaining = new Set(source.rows.map(row => row.join(",")));
  if (remaining.size !== source.rows.length) return false;
  for (const [i, band] of claimed.entries()) {
    if (band.from >= band.before || (i && claimed[i - 1]!.before !== band.from)) return false;
    const raw = { from: band.from, after: band.from - 1, before: band.before, through: band.before - 1,
      percent: band.bps / 100, per_mille: band.bps / 10, bps: band.bps };
    if (!remaining.delete(source.columns.map(key => raw[key]).join(","))) return false;
  }
  return remaining.size === 0;
}

export function verifyMethodOutput(example: Example, value: unknown) {
  const result = MethodOutput.safeParse(value);
  if (!result.success || result.data.title !== example.title || result.data.subjectRef.entityId !== example.subject.entityId)
    return null;
  const { schedule } = result.data;
  if (example.terms ? !schedule || example.terms.companyId !== example.subject.entityId ||
      !matchesSource(example.terms, schedule) : schedule !== null) return null;
  return result.data;
}
