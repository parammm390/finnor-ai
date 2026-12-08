import { setTimeout as delay } from "node:timers/promises";
import { MAX_INSTRUCTION_EVENT_PAGE } from "@finnor/db";
import { requireContext, errorResponse, AuthError } from "../../../lib/auth";
import { instructionEventCursor, readInstructionTracePage } from "../../../lib/instruction-lifecycle";

const HEARTBEAT_MS = 25_000;
const POLL_MS = 500;
const INTAKE_WAIT_MS = 5_000;
const CEILING_MS = 120_000;

function lifecycleFrame(lifecycle: Awaited<ReturnType<typeof readInstructionTracePage>>["lifecycle"], complete: boolean, after: number): string {
  return `event: lifecycle\ndata: ${JSON.stringify({ ...lifecycle, complete, after })}\n\n`;
}

export async function GET(req: Request): Promise<Response> {
  try {
    const ctx = await requireContext(req);
    const params = new URL(req.url).searchParams;
    const instructionId = params.get("instructionId");
    if (!instructionId) throw new AuthError("instructionId is required", 400);
    const startAfter = instructionEventCursor(req.headers.get("last-event-id"));
    if (startAfter === null) throw new AuthError("last-event-id must be a non-negative integer", 400);

    const read = (after: number) => readInstructionTracePage(ctx, instructionId, after, MAX_INSTRUCTION_EVENT_PAGE);
    const intakeDeadline = Date.now() + (params.get("awaitIntake") === "1" && startAfter === 0 ? INTAKE_WAIT_MS : 0);
    const firstPage = await (async () => {
      for (;;) {
        try {
          return await read(startAfter);
        } catch (error) {
          const remaining = intakeDeadline - Date.now();
          if (!(error instanceof AuthError) || error.status !== 404 || remaining <= 0 || req.signal.aborted) throw error;
          await delay(Math.min(POLL_MS, remaining), undefined, { signal: req.signal });
        }
      }
    })();
    const cancelled = new AbortController();
    const signal = AbortSignal.any([req.signal, cancelled.signal]);
    const deadline = Date.now() + CEILING_MS;
    const encoder = new TextEncoder();

    const frames = (async function* () {
      let page = firstPage;
      let after = startAfter;
      let heartbeat = Date.now();
      let lastLifecycle = lifecycleFrame(page.lifecycle, false, after);
      if (signal.aborted) return;
      yield ": connected\n\n";
      yield lastLifecycle;

      while (!signal.aborted && Date.now() < deadline) {
        for (const row of page.events) {
          if (signal.aborted || Date.now() >= deadline) return;
          after = row.seq;
          yield `id: ${row.seq}\ndata: ${JSON.stringify(row)}\n\n`;
        }

        const complete = !page.page.hasMore;
        const nextLifecycle = lifecycleFrame(page.lifecycle, complete, after);
        if (nextLifecycle !== lastLifecycle) {
          lastLifecycle = nextLifecycle;
          yield nextLifecycle;
        }
        if (complete && page.lifecycle.terminalPhase) return;

        try {
          if (complete) {
            if (Date.now() - heartbeat >= HEARTBEAT_MS) {
              heartbeat = Date.now();
              yield ": heartbeat\n\n";
            }
            await delay(Math.max(0, Math.min(POLL_MS, deadline - Date.now())), undefined, { signal });
          }
          if (signal.aborted || Date.now() >= deadline) return;
          page = await read(after);
        } catch (error) {
          if (signal.aborted || error instanceof AuthError) return;
          throw error;
        }
      }
    })();

    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = await frames.next();
        if (cancelled.signal.aborted) return;
        if (next.done || signal.aborted) controller.close();
        else controller.enqueue(encoder.encode(next.value));
      },
      async cancel() {
        cancelled.abort();
        await frames.return(undefined);
      },
    });

    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "private, no-store, no-transform",
        "x-accel-buffering": "no",
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
