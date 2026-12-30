export const REQUEST_READ_DEADLINE_HEADER = "x-finnor-read-deadline-at";
export const REQUEST_READ_TIMEOUT_MS = 20_000;
export const REQUEST_READ_LOCK_RETRY_HEADER = "x-finnor-read-lock-retry";
export const REQUEST_READ_LOCK_RETRY = "once";

const companyBrainReads = new Set([
  "roots", "projection", "search", "object", "traverse", "provenance", "history",
  "evidence-lineage", "decision-lineage", "available-actions", "context",
]);

/** Operations whose HTTP caller owns the projection. Durable Work intake and
 * owner-specific Company Brain operations have their own execution contracts. */
export function isRequestOwnedRead(method: string, segments: readonly string[]): boolean {
  if (method === "POST" && segments.length === 3 && segments[0] === "works" && segments[2] === "investigation") return true;
  if (segments.length !== 2) return false;
  const [family, operation] = segments;
  return method === "GET" && family === "works"
    || method === "POST" && family === "company-brain" && operation !== undefined && companyBrainReads.has(operation);
}
