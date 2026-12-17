// L9. Loaded only by the disposable loopback runner. Observe arrivals before
// the provider's idempotent Map can overwrite a second physical submission.
// Never read headers, query strings, payloads or unrelated request paths.
import { subscribe } from "node:diagnostics_channel";
import { appendFileSync } from "node:fs";
import { join } from "node:path";

const directory = process.env.FINNOR_PE_OBJECTIVE_EVIDENCE_DIR;
if (process.env.NODE_ENV !== "test" || !directory) throw Error("Disposable observations only");
const note = (event) =>
  appendFileSync(join(directory, "destination.ndjson"), JSON.stringify(event) + "\n", { mode: 0o600 });
subscribe("http.server.request.start", ({ request }) => {
  if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.socket.remoteAddress)) return;
  // Heartbeat from the same HTTP server instrumentation for zero-write cases.
  if (request.method === "GET" && /^\/api\/works\/[0-9a-f-]{36}(?:\?|$)/.test(request.url)) {
    note({ kind: "work-read" });
  } else {
    const [, conditional, effect] =
      /^\/(conditional-)?operations(?:\/([0-9a-f-]{36}))?$/.exec(request.url.split("?")[0]) ?? [];
    const profile = conditional ? { conditional: true } : {};
    if (request.method === "POST" && /^\/(conditional-)?operations$/.test(request.url.split("?")[0])) {
      note({ kind: "submission", endpoint: request.url.split("?")[0], at: new Date().toISOString(), ...profile });
    } else if (request.method === "GET" && effect) {
      note({ kind: "observation", endpoint: request.url.split("/")[1], effect, ...profile });
    }
  }
});
