import { createHash, timingSafeEqual } from "node:crypto"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { pathToFileURL } from "node:url"
import handler from "./api/index.mjs"

export function serve(config) {
  const { role, commit, accessHash, passwordHash, signingKey, slot } = config
  if (!["app", "auth"].includes(role) || !/^[a-f0-9]{40}$/.test(commit) ||
      !/^[a-f0-9]{24}$/.test(slot) || ![accessHash, signingKey].every(value => /^[a-f0-9]{64}$/.test(value)) ||
      (role === "auth" && !/^[a-f0-9]{64}$/.test(passwordHash))) throw new Error("Incomplete supplier credentials")
  const origins = { app: "https://supplier-canary.finnorai.com", auth: "https://supplier-auth.finnorai.com" }
  // Each process serves one role. Never inherit release metadata or user credentials.
  Object.assign(process.env, {
    PORTAL_ROLE: role, APP_ORIGIN: origins.app, AUTH_ORIGIN: origins.auth,
    FINNOR_COMMIT_SHA: commit, FINNOR_ENVIRONMENT: "production", FINNOR_RELEASE_SOURCE: "github-actions",
    FINNOR_DEPLOYMENT_ID: "ec2-" + slot + "-" + role, CANARY_SIGNING_KEY: signingKey,
  })
  if (role === "auth") {
    process.env.CANARY_USERNAME = "supplier@canary.invalid"
    process.env.CANARY_PASSWORD_SHA256 = passwordHash
  }
  const server = createServer({ requestTimeout: 10000, headersTimeout: 5000, maxHeaderSize: 16384 }, async (req, res) => {
    res.setHeader("Cache-Control", "no-store")
    res.setHeader("Referrer-Policy", "no-referrer")
    res.setHeader("X-Content-Type-Options", "nosniff")
    try {
      const token = req.headers["x-finnor-supplier-access"] || ""
      if (!timingSafeEqual(createHash("sha256").update(token).digest(), Buffer.from(accessHash, "hex"))) {
        res.writeHead(403).end()
        return
      }
      if (req.headers.host !== new URL(origins[role]).host || !/^\/(?![\/\\])/.test(req.url)) {
        res.writeHead(400).end()
        return
      }
      if (req.method === "POST") {
        if (role !== "auth" || req.url !== "/login" || req.headers.origin !== origins.auth ||
            req.headers["content-type"]?.split(";")[0] !== "application/x-www-form-urlencoded") {
          res.writeHead(403).end()
          return
        }
        const chunks = []
        let bytes = 0
        for await (const chunk of req) {
          bytes += chunk.length
          if (bytes > 4096) return res.writeHead(413).end()
          chunks.push(chunk)
        }
        req.body = Buffer.concat(chunks).toString()
      } else if (req.method !== "GET") return res.writeHead(405).end()
      handler(req, res)
    } catch {
      if (!res.headersSent) res.writeHead(400)
      res.end()
    }
  })
  server.maxConnections = 32
  return server
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.env.LISTEN_PID !== String(process.pid) || process.env.LISTEN_FDS !== "1") throw new Error("One systemd socket required")
  const server = serve(JSON.parse(readFileSync(process.env.CREDENTIALS_DIRECTORY + "/config", "utf8")))
  let idle
  function arm() {
    clearTimeout(idle)
    idle = setTimeout(() => server.close(), 60000)
  }
  server.on("connection", socket => {
    clearTimeout(idle)
    socket.on("close", () => server.getConnections((err, count) => { if (!err && !count) arm() }))
  })
  server.setTimeout(15000, socket => socket.destroy())
  server.listen({ fd: 3 }, arm)
}
