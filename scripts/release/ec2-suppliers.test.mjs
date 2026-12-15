import test from "node:test"
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { request } from "node:http"
import { readFileSync } from "node:fs"
import { randomBytes } from "node:crypto"
import { credentials, certifySuppliers, sha, verifyPair } from "./ec2-suppliers.mjs"

const secret = () => randomBytes(32).toString("hex")
const keys = { app: secret(), auth: secret(), password: secret() }
const artifact = secret(), commit = secret().slice(0, 40), signingKey = secret()
const slot = sha(artifact + sha(keys.app) + sha(keys.auth) + sha(keys.password)).slice(0, 24)

test("supplier preflight rejects missing or shared keys", () => {
  assert.throws(() => credentials({}))
  assert.throws(() => credentials({ FINNOR_SUPPLIER_APP_ACCESS: keys.app, FINNOR_SUPPLIER_AUTH_ACCESS: keys.app, FINNOR_SUPPLIER_PASSWORD: keys.password }))
})

test("isolated Node services enforce both gates, login, callback, record and release identity", async t => {
  const ports = {}
  for (const role of ["app", "auth"]) {
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      import { serve } from "./finnor-os/apps/supplier-canary/ec2.mjs"
      const server = serve(JSON.parse(process.env.FIXTURE))
      server.listen(0,"127.0.0.1",()=>console.log(server.address().port))
    `], { env: { FIXTURE: JSON.stringify({ role, slot, commit, signingKey, accessHash: sha(keys[role]), passwordHash: sha(keys.password) }) },
      stdio: ["ignore", "pipe", "inherit"] })
    t.after(() => child.kill())
    ports[role] = Number((await once(child.stdout, "data"))[0])
  }
  const send = (url, options) => new Promise((resolve, reject) => {
    const { hostname, pathname, search } = new URL(url)
    const req = request({ hostname: "127.0.0.1", port: ports[hostname === "supplier-auth.finnorai.com" ? "auth" : "app"],
      path: pathname + search, headers: { ...options.headers, host: hostname }, method: options.method, signal: options.signal }, res => {
      const chunks = []
      res.on("data", data => chunks.push(data))
      res.on("end", () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode, headers: res.headers })))
    })
    req.on("error", reject)
    req.end(options.body?.toString())
  })
  await verifyPair(commit, slot, true, keys, send)
  await verifyPair(commit, slot, false, keys, send)
  await assert.rejects(verifyPair("0".repeat(40), slot, false, keys, send), /commitSha/)
  await assert.rejects(verifyPair(commit, "0".repeat(24), true, keys, send), /slot/)
  await assert.rejects(verifyPair(commit, slot, false, { ...keys, password: secret() }, send), /401/)
})

test("a failed preview or final confirmation reverts both roles and blocks the release", async () => {
  for (const failAt of ["preview", "public", "none"]) {
    const seen = []
    const run = certifySuppliers(artifact, commit, keys, async params => {
      assert.deepEqual(params.SupplierHashes, [[sha(keys.app), sha(keys.auth), sha(keys.password)].join(",")])
      const phase = params.SupplierPhase[0]
      seen.push(phase)
      return { receipt: { supplier: { slot, phase } } }
    }, async (_commit, _slot, preview) => {
      const phase = preview ? "preview" : "public"
      seen.push(phase)
      if (phase === failAt) throw new Error("probe failed")
    })
    if (failAt === "none") await run
    else await assert.rejects(run, /probe failed/)
    assert.deepEqual(seen, failAt === "preview" ? ["prepare", "preview", "revert"] :
      ["prepare", "preview", "promote", "public", ...(failAt === "public" ? ["revert"] : [])])
  }
})

test("the pinned controller preserves unrelated routes, rejects partial pairs and restores the prior slot", () => {
  const file = "infra/aws/finnor-virginia-origin/supplier.py"
  const document = JSON.parse(readFileSync("infra/aws/finnor-ec2-stage.json"))
  const controller = readFileSync(file, "utf8")
  const executable = controller.match(/^ExecStart=(\S+) /m)?.[1]
  const bootstrap = readFileSync("infra/aws/finnor-virginia-origin/bootstrap.sh", "utf8")
  assert.ok(executable && bootstrap.includes('bin/node" ' + executable + "\n"))
  assert.ok(document.mainSteps[0].inputs.runCommand.join("\n").includes(sha(readFileSync(file))))
  const result = spawnSync("python3", ["-B", "-c", `
import runpy, tempfile, pathlib
p = runpy.run_path("infra/aws/finnor-virginia-origin/supplier.py")
publish = p["publish"]
core = [{"match":[{"host":["finnorai.com"]}]},{"match":[{"host":["realtime.finnorai.com"]}]}]
old = "c" * 24
routes = p["pair"](old) + core
def admin(method, desired=None, etag=None):
    global routes
    if method == "GET":
        return routes, "etag"
    assert method == "PATCH" and etag == "etag" and desired[-2:] == core
    routes = desired
with tempfile.TemporaryDirectory() as tmp:
    publish.__globals__.update(BASE=pathlib.Path(tmp), request=admin, install=lambda *a: None, retire=lambda *a: None)
    def run(phase):
        return publish(None,"a"*40,"b"*64,phase,dict(app="1"*64,auth="2"*64,password="3"*64))["slot"]
    new = run("prepare")
    assert p["split_routes"](routes) == (core, old, new)
    run("promote")
    assert p["split_routes"](routes) == (core, new, None)
    run("revert")
    assert routes == p["pair"](old) + core
    try: p["split_routes"](routes[1:])
    except ValueError: pass
    else: raise AssertionError("partial pair accepted")
    try: run("promote")
    except ValueError: pass
    else: raise AssertionError("stale candidate accepted")
  `], { encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
})

test("the production entry point accepts an inherited Unix socket and isolated credentials", () => {
  const result = spawnSync("python3", ["-B", "-c", `
import hashlib, http.client, json, os, pathlib, socket, subprocess, tempfile
with tempfile.TemporaryDirectory(dir="/tmp") as directory:
    listener = socket.socket(socket.AF_UNIX)
    address = directory + "/supplier.sock"
    listener.bind(address)
    listener.listen()
    config = dict(role="app", commit="a"*40, slot="b"*24, signingKey="c"*64,
                  accessHash=hashlib.sha256(b"automation").hexdigest())
    pathlib.Path(directory, "config").write_text(json.dumps(config))
    fd = listener.fileno()
    command = "export LISTEN_PID=$$; exec node finnor-os/apps/supplier-canary/ec2.mjs"
    if fd != 3:
        command = "exec 3<&" + str(fd) + "; " + command
    with subprocess.Popen(["/bin/sh", "-ec", command], pass_fds=(fd,),
                          env={"PATH":os.environ["PATH"],"LISTEN_FDS":"1","CREDENTIALS_DIRECTORY":directory}) as child:
        try:
            client = http.client.HTTPConnection("supplier-canary.finnorai.com", timeout=4)
            client.sock = socket.socket(socket.AF_UNIX)
            client.sock.settimeout(4)
            client.sock.connect(address)
            client.request("GET", "/health", headers={"X-Finnor-Supplier-Access":"automation"})
            response = client.getresponse()
            assert response.status == 200 and json.load(response)["deploymentId"] == "ec2-" + "b"*24 + "-app"
            client.close()
        finally:
            child.terminate()
            listener.close()
  `], { timeout: 8000, encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
})
