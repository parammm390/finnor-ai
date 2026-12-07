import { createServer } from "node:http"

const { FINNOR_ENVIRONMENT, FINNOR_EC2_AI_CAPACITY, FINNOR_COMMIT_SHA, FINNOR_RELEASE_SOURCE,
  FINNOR_BUILD_ID, FINNOR_VERSION, PORT } = process.env
if (FINNOR_ENVIRONMENT !== "production" || FINNOR_EC2_AI_CAPACITY !== "disabled" ||
    !/^[0-9a-f]{40}$/.test(FINNOR_COMMIT_SHA ?? "") || !/^[0-9]{4,5}$/.test(PORT ?? "") ||
    Number(PORT) < 1024 || Number(PORT) > 65535) {
  throw new Error("Realtime availability listener requires a declared production slot and loopback port")
}

createServer((request, response) => {
  response.writeHead(503, { "content-type": "application/json", "cache-control": "no-store" })
  response.end(JSON.stringify({
    ok: false, realtime: false, state: "disabled", code: "no_upstream",
    message: "Realtime is not available on this origin.",
    release: {
      service: "finnor-realtime-origin", environment: FINNOR_ENVIRONMENT, traceable: true,
      commitSha: FINNOR_COMMIT_SHA, buildId: FINNOR_BUILD_ID, version: FINNOR_VERSION, source: FINNOR_RELEASE_SOURCE,
    },
  }))
}).listen(Number(PORT), "127.0.0.1")
