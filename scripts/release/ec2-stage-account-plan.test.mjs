import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import test from "node:test"
import { activationFailureReason, activationMemoryDiagnostic, EXISTING_ORIGIN_ARTIFACT_LIMIT, requireArtifactSize, requireHealthyTarget, verifyStageAccountPlan } from "./stage-ec2-release.mjs"

const account = "111122223333"
const region = "us-east-1"
function rejectAws(message) {
  return () => { throw Object.assign(new Error("Read failed"), { stderr: message }) }
}
const missing = "aws: [ERROR]: An error occurred (ResourceNotFoundException) when calling the GetAccountPlanState operation: Missing data for account: " + account
test("active Free remains valid for normal releases", () => {
  const readAws = (...args) => {
    assert.deepEqual(args, [region, "freetier", "get-account-plan-state"])
    return { accountPlanType: "FREE", accountPlanStatus: "ACTIVE" }
  }
  assert.equal(verifyStageAccountPlan(region, account, { readAws }), "free-active")
})
test("unscoped plan checks reject missing data unless the existing origin is authorized", () => {
  const readAws = rejectAws(missing)
  assert.throws(() => verifyStageAccountPlan(region, account, { readAws }))
  assert.equal(verifyStageAccountPlan(region, account, { readAws, existingOriginOnly: true }), "member-plan-unavailable")
})
test("all other unknown and non-eligible plan results fail closed in both modes", () => {
  for (const existingOriginOnly of [false, true]) {
    for (const error of [missing+"5", missing.replace("GetAccountPlanState", "DescribeInstances"),
      missing + "\nAccessDeniedException", "(ResourceNotFoundException)\nMissing data for account: " + account,
      missing.replace("Missing data", "Unknown failure: Missing data"), missing.replace("ResourceNotFoundException","AccessDeniedException"),
      missing.replace(account,"222233334444"), "timeout"]) {
      assert.throws(() => verifyStageAccountPlan(region, account, { readAws: rejectAws(error), existingOriginOnly }))
    }
    for (const response of [undefined, {}, { accountId: "222233334444", accountPlanType: "FREE", accountPlanStatus: "ACTIVE" },
      { accountPlanType: "PAID", accountPlanStatus: "ACTIVE" },
      { accountPlanType: "FREE", accountPlanStatus: "EXPIRED" }]) {
      assert.throws(() => verifyStageAccountPlan(region, account, { readAws: () => response, existingOriginOnly }))
    }
  }
})
// Replay the target and CLI diagnostic from Actions job 154890992201.
const project = "147192460071"
const host = "i-0174a84f94a12d703"
const push = {
  GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main",
  FINNOR_EC2_STAGE_BUCKET: "finnor-virginia-ec2-release-artifacts-eijhrfn7f0zm",
}
function checkTarget(phase, { env = push, instance = host, awsRegion = region, caller = project,
  ping = "Online", state = "running", plan = rejectAws("\n" + missing.replace(account, project) + "\n") } = {}) {
  const readAws = (_, service, action) => {
    switch (service + "/" + action) {
      case "sts/get-caller-identity": return { Account: caller }
      case "freetier/get-account-plan-state": return plan()
      case "ec2/describe-instances": return { Reservations: [{ Instances: [
        { InstanceId: instance, State: { Name: state }, Architecture: "arm64" },
      ] }] }
      case "ssm/describe-instance-information": return { InstanceInformationList: [{ InstanceId: instance, PingStatus: ping }] }
      default: throw new Error("Unexpected AWS request")
    }
  }
  return requireHealthyTarget(awsRegion, project, instance, { phase, env, readAws })
}

test("a protected push may use the pinned origin for staging and activation only", () => {
  for (const phase of ["stage", "activate"]) {
    const env = phase === "stage" ? push : { GITHUB_REF: push.GITHUB_REF, GITHUB_EVENT_NAME: "push" }
    assert.equal(checkTarget(phase, { env }), "member-plan-unavailable")
    assert.throws(() => checkTarget(phase, { caller: account }), /different production project/)
    assert.throws(() => checkTarget(phase, { state: "stopped" }), /running ARM64/)
    assert.throws(() => checkTarget(phase, { ping: "Offline" }), /offline/)
    assert.throws(() => checkTarget(phase, { plan: () => ({ accountPlanType: "PAID", accountPlanStatus: "ACTIVE" }) }), /active Free/)
    for (const changes of [{ instance: "i-00000000000000001" }, { awsRegion: "us-west-2" },
      { env: { ...push, GITHUB_REF: "refs/heads/topic" } }, { env: { ...push, GITHUB_EVENT_NAME: "workflow_dispatch" } }]) {
      assert.throws(() => checkTarget(phase, changes), /Read failed/)
    }
  }
  assert.throws(() => checkTarget("stage", { env: { ...push, FINNOR_EC2_STAGE_BUCKET: "different" } }), /Read failed/)
  assert.throws(() => checkTarget("unknown"), /Read failed/)
})

test("dispatch continues to distinguish preparation from activation", () => {
  const env = { ...push, GITHUB_EVENT_NAME: "workflow_dispatch", FINNOR_EC2_EXISTING_ORIGIN_ONLY: "true" }
  assert.equal(checkTarget("stage", { env }), "member-plan-unavailable")
  assert.throws(() => checkTarget("activate", { env }), /Read failed/)
  env.FINNOR_EC2_RECOVER_EXISTING_ORIGIN = "true"
  assert.equal(checkTarget("activate", { env }), "member-plan-unavailable")
  for (const phase of ["stage", "activate"]) {
    assert.throws(() => checkTarget(phase, { env, instance: "i-00000000000000001" }), /Read failed/)
    assert.throws(() => checkTarget(phase, { env, awsRegion: "us-west-2" }), /Read failed/)
  }
  assert.throws(() => checkTarget("stage", { env: { ...env, FINNOR_EC2_STAGE_BUCKET: "different" } }), /Read failed/)
})

test("preparation-only is gated away from both deployment jobs and delivery verdict", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/production-release.yml", import.meta.url), "utf8")
  for (const job of ["ec2-deploy", "release", "production-delivery"]) {
    const stanza = workflow.split("\n  " + job + ":\n")[1].split(/\n  [a-z][a-z0-9-]*:\n/)[0]
    assert.match(stanza, /if: \$\{\{ inputs\.stage_existing_origin_only != true &&/)
  }
})

test("the existing-origin limit applies before upload and to the activation receipt", () => {
  const limit = 1024 ** 3
  assert.equal(EXISTING_ORIGIN_ARTIFACT_LIMIT, limit)
  for (const phase of ["stage", "activate"]) {
    const plan = checkTarget(phase)
    requireArtifactSize(limit, plan, push)
    for (const bytes of [limit + 1, undefined, 0, -1, 0.5, "123"]) {
      assert.throws(() => requireArtifactSize(bytes, plan, push), /1 GiB/)
    }
  }
  assert.throws(() => requireArtifactSize(limit + 1, "free-active", { FINNOR_EC2_EXISTING_ORIGIN_ONLY: "true" }), /1 GiB/)
  requireArtifactSize(limit + 1, "free-active", push)
  const stage = readFileSync(new URL("./stage-ec2-release.mjs", import.meta.url), "utf8")
  const check = stage.indexOf("requireArtifactSize(contentLength, plan)")
  assert(check >= 0 && check < stage.indexOf('"put-object"'))
  const activation = readFileSync(new URL("./activate-ec2-release.mjs", import.meta.url), "utf8")
  const receipt = activation.indexOf("requireArtifactSize(stage.artifactBytes, plan)")
  assert(receipt >= 0 && receipt < activation.indexOf('"--preflight-only"'))
})

test("the stage document refuses to write artifacts without host tools and a live Caddy admin API", () => {
  const document = JSON.parse(readFileSync(new URL("../../infra/aws/finnor-ec2-stage.json", import.meta.url), "utf8"))
  const script = document.mainSteps[0].inputs.runCommand
  const python = script.slice(script.indexOf("python3 - <<'PY'") + 1, -1).join("\n")
  const result = spawnSync("python3", ["-c", `
import http.client
import os
import subprocess
import sys
import tarfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

stage = compile(sys.stdin.read(), "stageCertifiedWeb", "exec")
parameters = {
    "Account": "1" * 12, "Bucket": "finnor-stage", "CommitSha": "a" * 40,
    "ArtifactSha256": "b" * 64, "ArtifactBytes": "123", "ContractSha256": "c" * 64,
}
for missing, docker, caddy, expected in (
    ("psql", None, 200, "Missing EC2 release prerequisites: psql"),
    ("node", None, 200, "Missing EC2 release prerequisites: node"),
    ("aws", None, 200, "Missing EC2 release prerequisites: aws"),
    ("docker", None, 200, "Missing EC2 release prerequisites: docker"),
    (None, subprocess.CalledProcessError(1, "docker"), 200, "EC2 release prerequisite unavailable: Docker daemon"),
    (None, None, 503, "EC2 release prerequisite unavailable: Caddy admin API"),
    (None, None, 200, "staging directory reached"),
):
    with (
        patch.dict(os.environ, {"SSM_" + k: v for k, v in parameters.items()}),
        patch("platform.machine", return_value="aarch64"),
        patch("shutil.which", side_effect=lambda name: None if name == missing else "/usr/bin/" + name),
        patch.object(tarfile, "data_filter", create=True),
        patch.object(subprocess, "run", side_effect=docker),
        patch.object(http.client.HTTPConnection, "request"),
        patch.object(http.client.HTTPConnection, "getresponse", return_value=SimpleNamespace(status=caddy)),
        patch.object(Path, "mkdir", side_effect=SystemExit("staging directory reached")),
    ):
        try:
            exec(stage, {})
        except SystemExit as error:
            assert str(error) == expected, (str(error), expected)
        else:
            raise AssertionError("stage did not exit")
`], { input: python, encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr || result.error?.message)
})

test("only numeric activation memory measurements reach CI from command stderr", () => {
  const line = "EC2 activation needs 12288 MiB available for candidate limits and host headroom, observed 12120 MiB"
  assert.equal(activationMemoryDiagnostic(line + "\nprivate diagnostic"), " (host memory required 12288 MiB, available 12120 MiB)")
  assert.equal(activationMemoryDiagnostic(line + " private diagnostic"), "")
  assert.equal(activationMemoryDiagnostic(undefined), "")
})

test("activation reports only fixed failure labels even if remote stderr includes credentials", () => {
  const secret = "postgres://fixture:private@localhost/finnor"
  assert.equal(activationFailureReason("Docker exhausted host disk space"), "host disk space")
  assert.equal(activationFailureReason("EC2 activation needs 12288 MiB available for candidate limits and host headroom\n" + secret), "host memory headroom")
  assert.equal(activationFailureReason("Docker pull failed; inspect the release host for details\n" + secret), "runtime image pull")
  assert.equal(activationFailureReason("Live failure is not confined to the obsolete schema\r\nTraceback"), "live readiness outside schema transition")
  assert.equal(activationFailureReason("[Errno 28] No space left on device: " + secret), "host disk space")
  for (const text of [undefined, secret, "Missing certified standalone slot " + secret, "::warning::" + secret]) {
    assert.equal(activationFailureReason(text), "inspect Systems Manager command output")
  }
})
test("memory pressure retires only verified, unrouted listeners older than the rollback", () => {
  const source = new URL("../../infra/aws/finnor-virginia-origin/prepare-activation.py", import.meta.url)
  const result = spawnSync("python3", ["-B", "-c", String.raw`
import hashlib, json, runpy, sys, tempfile
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, str(Path(sys.argv[1]).parent))
g = runpy.run_path(sys.argv[1])["prepare_release"].__globals__
control = g["control"]
real_read = Path.read_text
head = "ledger.sql"

def check(case):
    with tempfile.TemporaryDirectory() as temp:
        control.CONFIG = control.STATE = Path(temp)
        records = control.CONFIG / "slots"
        records.mkdir()
        running, containers, stopped = {}, {}, []
        def add(n):
            sha, artifact = str(n)*40, str(n)*64
            prefix = "finnor-" + sha[:12] + "-" + artifact[:16]
            names = [prefix + "-" + role for role in control.ORIGINS]
            ports = [8000 + n*10 + j for j in range(3)]
            entry = g["slot_record"](sha, head, ports, names)
            entry["workers"] = g["worker_names"](prefix)
            control.atomic_json(records / (sha + "-" + artifact + ".json"), entry)
            for index, name in enumerate(names):
                cid = ("%02x" % (10*n + index))*32
                running[name] = cid
                env = g["release_env"](sha, "github-actions", False)
                env.update(PORT=str(ports[1]), SSE_PORT=str(ports[2]), FINNOR_OS_API_URL="http://" + entry["slot"]["api"])
                env["CENTROPY_SSE_GATEWAY_URL"] = "http://" + entry["slot"]["realtime"]
                containers[cid] = {"Id":cid, "Name":"/"+name, "State":{"Running":True},
                    "HostConfig":{"NetworkMode":"host"}, "Config":{"Env":[k+"="+v for k,v in env.items()],
                    "Cmd":["server", "--port", str(ports[0])]}}
            return entry
        stale, rollback, live = add(1), add(2), add(3)
        stale_ids = {running[name] for name in stale["containers"].values()}
        web = containers[running[live["containers"]["frontend"]]]
        if case == "wrong_api": web["Config"]["Env"].append("FINNOR_OS_API_URL=http://" + stale["slot"]["api"])
        plan = {"schema":"finnor.ec2-traffic.v1", "candidate":live["slot"], "previous":rollback["slot"],
                "hosts":control.HOSTS,"ids":control.IDS,"migrationHead":head}
        prepared = {"artifactIdentity":"3"*64, "plan":plan}
        control.atomic_json(control.CONFIG / "prepared-activation.json", prepared)
        (control.STATE / "activation").mkdir()
        receipt = {"schema":"finnor.ec2-traffic-receipt.v1","commitSha":"3"*40,"state":"active",
                   "planDigest":hashlib.sha256(json.dumps(plan,sort_keys=True,separators=(",",":")).encode()).hexdigest(),
                   "migrationHead":head}
        if case == "interrupted": receipt["state"] = "rolling-back"
        if case == "mismatch": receipt["planDigest"] = "0"*64
        control.atomic_json(control.STATE / "activation" / ("3"*64+".json"), receipt)
        config = control.caddy_config(live["slot"])["apps"]["http"]["servers"]
        if case == "other_route": config["extra"] = {"routes":[{"handle":[{"upstreams":[{"dial":stale["slot"]["api"]}]}]}]}
        if case == "routed": config = control.caddy_config(stale["slot"])["apps"]["http"]["servers"]
        if case == "alias": containers[running[stale["containers"]["api"]]]["Id"] = running[live["containers"]["api"]]
        if case == "wrong_owner":
            containers[running[stale["containers"]["realtime"]]]["Config"]["Env"] = []
        if case == "worker":
            running[stale["workers"][0]] = "9"*64
        reads = []
        def caddy(method):
            reads.append(method)
            return config, ("changed" if len(reads)>1 and case == "race" else "etag")
        def docker(*args, **kwargs):
            if args[0] == "ps":
                return "\n".join(name+" "+cid for name,cid in running.items())
            if args[:2] == ("container","inspect"):
                return json.dumps([containers[args[2]]])
            if args[0] == "stop":
                for cid in args[3:]:
                    assert cid in stale_ids
                    stopped.append(cid)
                return ""
            raise AssertionError(args)
        g.update(docker=docker,caddy=caddy,established_connections=lambda ports: case == "connected")
        def read(path,*args,**kw):
            if path != Path("/proc/meminfo"): return real_read(path,*args,**kw)
            if case == "missing": return ""
            enough = case == "enough" or (case != "still_short" and set(stopped) == stale_ids)
            return "MemAvailable: %d kB\n" % (12288*1024 - (0 if enough else 1))
        with patch.object(Path, "read_text", read):
            try:
                g["require_activation_memory"](8192, records, live["slot"], ("1" if case == "incoming" else "4")*40, web)
                assert case in ("reclaim","enough"), case
            except RuntimeError:
                assert case not in ("reclaim","enough"), case
        assert set(stopped) == (stale_ids if case in ("reclaim","still_short") else set()), case
        assert len(list(records.iterdir())) == 3
        if case == "enough": assert not reads

for case in ("reclaim","enough","connected","still_short","missing","wrong_owner","worker","other_route",
             "interrupted","mismatch","race","routed","alias","incoming","wrong_api"):
    check(case)
`, source.pathname], { encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr || result.error?.message)
})
