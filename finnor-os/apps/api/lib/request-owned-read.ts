import { checkRequestRead, DatabaseExecutionDeadlineError, withDatabaseExecutionDeadline } from "@finnor/db";
import { REQUEST_READ_DEADLINE_HEADER, REQUEST_READ_LOCK_RETRY, REQUEST_READ_LOCK_RETRY_HEADER, REQUEST_READ_TIMEOUT_MS } from "@finnor/shared-types";

/** The gateway supplies its absolute deadline. Direct calls use the local
 * route ceiling, and any transport hint can only shorten that ceiling. The
 * owning handler decides whether this scope applies. */
export async function withRequestOwnedRead(req: Request, read: (signal: AbortSignal) => Promise<Response>): Promise<Response> {
  const now = Date.now();
  const header = req.headers.get(REQUEST_READ_DEADLINE_HEADER);
  const requested = header && /^\d{1,16}$/.test(header) ? Number(header) : NaN;
  const budget = Number.isSafeInteger(requested) ? Math.min(REQUEST_READ_TIMEOUT_MS, requested - now) : REQUEST_READ_TIMEOUT_MS;
  const timeout = () => Response.json({ error: "Read deadline exceeded" }, { status: 504, headers: { "cache-control": "private, no-store" } });
  if (budget <= 0) return timeout();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), budget);
  const signal = AbortSignal.any([req.signal, controller.signal]);
  try {
    return await withDatabaseExecutionDeadline(performance.now() + budget, async () => {
      checkRequestRead();
      const result = await read(signal);
      checkRequestRead();
      return result;
    }, signal, req.headers.get(REQUEST_READ_LOCK_RETRY_HEADER) === REQUEST_READ_LOCK_RETRY);
  } catch (error) {
    if (controller.signal.aborted || error instanceof DatabaseExecutionDeadlineError) return timeout();
    if (req.signal.aborted) return new Response(null, { status: 499, headers: { "cache-control": "private, no-store" } });
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
