import hashlib
import http.client
import json
import os
import re
import shutil
import socket
import stat
import subprocess
import sys
import time
from argparse import Namespace
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import urlopen

import control


ROOT = Path(__file__).resolve().parents[3]
SERVERS = "/config/apps/http/servers"
BOOTSTRAP = ("finnor-recovery-api", "finnor-recovery-frontend", "finnor-recovery-realtime")
CLASSES = ("REALTIME", "INTERACTIVE", "BACKGROUND", "HEAVY")
API_MEMORY, FRONTEND_MEMORY, SSE_MEMORY, HEADROOM = 1536, 512, 512, 1536
API_ENV = (
    "SECRETS_PROVIDER", "FINNOR_SECRET_IDS", "AWS_REGION", "AWS_EC2_METADATA_V1_DISABLED", "SUPABASE_URL",
    "WORKOS_CLIENT_ID", "WORKOS_ISSUER", "WORKOS_ENVIRONMENT", "FINNOR_AUTH_PROVIDER", "WORKOS_IDENTITY_BINDINGS",
    "FINNOR_API_INSTANCE_ID", "REDIS_URL",
)
FRONTEND_ENV = (
    "SECRETS_PROVIDER", "FINNOR_SECRET_IDS", "AWS_REGION", "AWS_EC2_METADATA_V1_DISABLED",
    "WORKOS_CLIENT_ID", "WORKOS_ISSUER", "WORKOS_ENVIRONMENT", "NEXT_PUBLIC_WORKOS_REDIRECT_URI",
    "NEXT_PUBLIC_FINNOR_AUTH_PROVIDER", "NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "NEXT_PUBLIC_CENTROPY_SSE_URL",
)


# Environment names are fixed here. A release may select providers, never
# assign an arbitrary secret to a process or reuse a previous slot's opt-ins.
PLANNERS = ("INTERACTIVE", "BACKGROUND")
TOOL_ROUTES = {
    "parallel_search": (PLANNERS, ("PARALLEL_API_KEY",), ()),
    "exa": (PLANNERS, ("EXA_API_KEY",), ()),
    "firecrawl": (PLANNERS, ("FIRECRAWL_API_KEY",), ()),
    "embeddings": ((*PLANNERS, "HEAVY"), ("EMBEDDINGS_API_KEY",), ()),
    "steel": (("HEAVY",), ("STEEL_API_KEY",), ()),
    "nango": (("API", "HEAVY"), ("NANGO_API_KEY",), ("FINNOR_NANGO_ENABLED", "FINNOR_NANGO_PROVIDER_CATALOG")),
    "langfuse": ((*PLANNERS, "HEAVY"), ("LANGFUSE_PUBLIC_KEY", "LANGFUSE_SECRET_KEY"),
                 ("LANGFUSE_ENABLED", "LANGFUSE_BASE_URL")),
    "modal": (("HEAVY",), ("MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET"),
              ("FINNOR_MODAL_ENABLED", "FINNOR_MODAL_APP_NAME", "FINNOR_MODAL_IMAGE_ID", "FINNOR_MODAL_MAX_RUNS_PER_TENANT_DAY")),
    "parallel": (("HEAVY",), ("PARALLEL_API_KEY",), ("FINNOR_PARALLEL_ENABLED", "FINNOR_PARALLEL_MAX_RUNS_PER_TENANT_DAY")),
    "parallel_monitors": (("HEAVY",), (), ("FINNOR_PARALLEL_MONITORS_ENABLED",)),
    "pageindex": (("HEAVY",), ("PAGEINDEX_API_KEY",), ("FINNOR_PAGEINDEX_ENABLED", "FINNOR_PAGEINDEX_MAX_RUNS_PER_TENANT_DAY")),
    "gepa": (("HEAVY",), (), ("FINNOR_GEPA_ENABLED", "FINNOR_GEPA_MAX_RUNS_PER_TENANT_DAY")),
    "gepa_candidates": (("API", "BACKGROUND", "HEAVY"), (), ("FINNOR_GEPA_PLANNER_CANDIDATES_ENABLED",)),
    "shinka": (("HEAVY",), (), ("FINNOR_SHINKA_ENABLED", "FINNOR_SHINKA_MAX_RUNS_PER_TENANT_DAY")),
}
TOOL_KEYS = {key for _, keys, _ in TOOL_ROUTES.values() for key in keys} | {"NANGO_WEBHOOK_SIGNING_KEY"}


def tool_environments(contract, disabled):
    profile = contract["release"]["deliveryProfiles"]["ec2"]
    selected = [] if disabled else profile.get("enabledTools", [])
    capabilities = contract["topology"]["capabilityUpgrades"]
    if (not isinstance(selected, list) or any(not isinstance(name, str) or name not in TOOL_ROUTES for name in selected)
            or len(set(selected)) != len(selected) or (selected and capabilities["rolloutEnabled"] is not True)):
        raise RuntimeError("Invalid EC2 tool selection")
    if "exa" in selected and "parallel_search" in selected:
        raise RuntimeError("Select a single public search provider")
    for tool, dependency in (("shinka", "modal"), ("parallel_monitors", "parallel"), ("gepa_candidates", "gepa")):
        if tool in selected and dependency not in selected:
            raise RuntimeError(f"{tool} requires {dependency}")
    refs = {**contract["topology"]["computePlane"]["providerRuntime"]["workerSecrets"],
            **capabilities["secrets"], **profile.get("toolSecrets", {})}
    versions = profile.get("toolParameterVersions", {})
    if not isinstance(versions, dict) or any(
        key not in TOOL_KEYS or type(version) is not int or version < 1 for key, version in versions.items()
    ):
        raise RuntimeError("Invalid managed tool parameter version")
    result = {}
    for role in ("API", *CLASSES):
        settings, secrets = {}, {}
        if role != "REALTIME":
            settings["FINNOR_CONFIGURED_TOOLS"] = json.dumps(sorted(selected))
        for name in selected:
            roles, keys, variables = TOOL_ROUTES[name]
            if role not in roles:
                continue
            if name == "nango" and role == "API":
                keys = (*keys, "NANGO_WEBHOOK_SIGNING_KEY")
            for key in keys:
                if refs.get(key) != "finnor/prod/" + key.lower().replace("_", "-"):
                    raise RuntimeError(f"Missing or invalid managed reference for {key}")
                if key in versions:
                    secrets[key] = "ssm:/finnor/prod/tools/" + key.lower().replace("_", "-") + ":" + str(versions[key])
                else:
                    secrets[key] = refs[key]
            if name == "steel" and "steelProjectId" in profile:
                project = profile["steelProjectId"]
                if not isinstance(project, str) or not re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", project):
                    raise RuntimeError("Invalid Steel project")
                settings["STEEL_PROJECT_ID"] = project
            for key in variables:
                value = capabilities["environment"].get(key)
                if (not isinstance(value, str) or not value.strip() or (key.endswith("_ENABLED") and value != "1")
                        or (key.endswith("_PER_TENANT_DAY") and not re.fullmatch(r"[1-9][0-9]{0,2}|1000", value))):
                    raise RuntimeError(f"Invalid tool setting for {key}")
                settings[key] = value
            if name == "embeddings":
                model = profile.get("voyageModel")
                if model not in ("voyage-4", "voyage-3.5"):
                    raise RuntimeError("Invalid Voyage model")
                settings["FINNOR_VOYAGE_MODEL"] = model
            if name == "pageindex":
                cap = profile.get("pageIndexMaxDocumentChatsPerTenantDay")
                if type(cap) is not int or not 1 <= cap <= 1000:
                    raise RuntimeError("Invalid PageIndex document chat cap")
                settings["FINNOR_PAGEINDEX_MAX_DOCUMENT_CHATS_PER_TENANT_DAY"] = str(cap)
        result[role] = (settings, secrets)
    return result


def with_tools(env, binding):
    settings, secrets = binding
    base = {k: v for k, v in json.loads(env["FINNOR_SECRET_IDS"]).items() if k not in TOOL_KEYS}
    return {**env, **settings, "FINNOR_SECRET_IDS": json.dumps({**base, **secrets})}


def docker(*args, env=None, timeout=15):
    result = subprocess.run(["docker", *args], env=env, timeout=timeout, capture_output=True, text=True)
    if result.returncode:
        if "no space left on device" in result.stderr.lower():
            raise RuntimeError("Docker exhausted host disk space")
        raise RuntimeError(f"Docker {args[0]} failed; inspect the release host for details")
    return result.stdout.strip()


def inspect(name):
    result = json.loads(docker("container", "inspect", name))[0]
    if not result["State"]["Running"] or result["HostConfig"]["NetworkMode"] != "host":
        raise RuntimeError("Release container must be running using host loopback")
    return result


def selected_env(container, keys):
    entries = dict(value.split("=", 1) for value in container["Config"]["Env"])
    return {key: entries[key] for key in keys if key in entries}


def start(name, image, env, command, extra=()):
    docker("run", "-d", "--name", name, "--platform", "linux/arm64", "--network", "host",
           "--restart", "unless-stopped", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
           *[arg for key in env for arg in ("--env", key)], *extra, image, *command,
           env={**os.environ, **env})


def fresh_ports(count):
    sockets = [socket.socket() for _ in range(count)]
    try:
        for sock in sockets:
            sock.bind(("127.0.0.1", 0))
        return [sock.getsockname()[1] for sock in sockets]
    finally:
        for sock in sockets:
            sock.close()


def release_env(sha, source, disabled=True):
    return {"FINNOR_ENVIRONMENT": "production", "NODE_ENV": "production",
            **({"FINNOR_EC2_AI_CAPACITY": "disabled"} if disabled else {}), "FINNOR_COMMIT_SHA": sha,
            "FINNOR_BUILD_ID": f"finnor-{sha[:12]}", "FINNOR_VERSION": f"0.1.0+{sha[:12]}",
            "FINNOR_RELEASE_SOURCE": source}


def frontend_deployment_id(container):
    deployment_id = selected_env(container, ("FINNOR_DEPLOYMENT_ID",)).get("FINNOR_DEPLOYMENT_ID")
    if not deployment_id or not re.fullmatch(r"i-[0-9a-f]{17}-frontend", deployment_id):
        raise RuntimeError("Previous frontend does not have the stable EC2 host identity")
    return deployment_id


def read(address, path, expected_status, timeout=5):
    try:
        response = urlopen(f"http://{address}{path}", timeout=timeout)
    except HTTPError as error:
        response = error
    with response:
        if response.code not in ((expected_status,) if isinstance(expected_status, int) else expected_status):
            raise RuntimeError("Loopback origin returned an unexpected status")
        return json.load(response)


def wait_release(address, path, status, sha):
    deadline = time.monotonic() + 40
    while True:
        try:
            body = read(address, path, status)
            release = body.get("release") if path == "/healthz" else body.get("provenance") if path == "/api/health" else body
            if not isinstance(release, dict) or release.get("commitSha") != sha:
                raise RuntimeError("Loopback origin reports a different release")
            return
        except (URLError, TimeoutError):
            if time.monotonic() >= deadline:
                raise RuntimeError("Loopback release origin did not start") from None
            time.sleep(1)


class InsufficientMemory(RuntimeError):
    pass


def require_memory(worker_mib):
    available = re.search(r"^MemAvailable:\s+(\d+) kB$", Path("/proc/meminfo").read_text(), re.MULTILINE)
    required = API_MEMORY + FRONTEND_MEMORY + SSE_MEMORY + worker_mib + HEADROOM
    if not available:
        raise RuntimeError("Cannot verify available host memory")
    if int(available[1]) < required * 1024:
        measured = int(available[1]) // 1024
        raise InsufficientMemory(f"EC2 activation needs {required} MiB available for candidate limits and host headroom, observed {measured} MiB")


def wait_for_reclaimed_memory(worker_mib):
    # Container exit and the kernel's MemAvailable update need not be simultaneous.
    for _ in range(5):
        try:
            return require_memory(worker_mib)
        except InsufficientMemory:
            time.sleep(1)
    require_memory(worker_mib)


def memory_limit(mib):
    return ("--memory", f"{mib}m", "--memory-swap", f"{mib}m")


def worker_names(prefix):
    return [f"{prefix}-worker-{workload.lower()}" for workload in CLASSES]


class CaddyConnection(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(self.timeout)
        self.sock.connect(str(control.SOCKET))


def caddy(method, body=None, headers=None):
    connection = CaddyConnection("localhost", timeout=8)
    try:
        connection.request(method, SERVERS, body, headers or {})
        response = connection.getresponse()
        data = response.read()
        if response.status != 200:
            raise RuntimeError(f"Caddy rejected {method} with HTTP {response.status}")
        return (json.loads(data), response.getheader("ETag")) if method == "GET" else None
    finally:
        connection.close()


def live_routes(config):
    handlers = {}
    for server in config.values():
        for route in server.get("routes", []):
            for role, host in control.HOSTS.items():
                if route.get("match") != [{"host": [host]}]:
                    continue
                if role in handlers or len(route.get("handle", [])) != 1:
                    raise RuntimeError("Caddy release routes are not uniquely identified")
                handlers[role] = route
    if handlers.keys() != control.HOSTS.keys():
        raise RuntimeError("Caddy is missing a production release route")
    return handlers


def target(route, role):
    handler = route["handle"][0]
    if (handler.get("@id") != control.IDS[role] or handler.get("handler") != "reverse_proxy"
            or handler.get("dynamic_upstreams") or len(handler.get("upstreams", [])) != 1):
        raise RuntimeError(f"Invalid owned Caddy {role} handler")
    return handler["upstreams"][0]["dial"]


def slot_record(sha, migration, ports, names):
    return {"slot": {"commitSha": sha, "migrationHead": migration,
                     **{role: f"127.0.0.1:{port}" for role, port in zip(control.ORIGINS, ports)}},
            "containers": dict(zip(control.ORIGINS, names))}


def start_unavailable_realtime(name, image, port, sha, source):
    program = (ROOT / "scripts/release/ec2-disabled-realtime.mjs").read_text()
    start(name, image, {**release_env(sha, source), "PORT": str(port)},
          ("node", "--input-type=module", "-e", program), ("--no-healthcheck",))
    try:
        wait_release(f"127.0.0.1:{port}", "/healthz", 503, sha)
    except (RuntimeError, OSError, ValueError):
        docker("rm", "-f", name)
        raise


def artifact_identity(commit, archive, digest, image_id, frontend_sha, frontend_tree):
    return hashlib.sha256(":".join((commit, archive, digest, image_id, frontend_sha, frontend_tree)).encode()).hexdigest()


def preparation_matches(record, commit, archive, digest, image_id, frontend_sha, frontend_tree):
    return record["plan"]["candidate"]["commitSha"] == commit and record["staged"] == {
        "webSha256": archive, "imageDigest": digest, "imageId": image_id,
        "frontendSlot": {"relativeDirectory": f"frontend-slots/{commit}-{frontend_sha}/standalone",
                         "treeSha256": frontend_tree},
    }


def previous_slot(records, bootstrap_sha, migration):
    config, etag = caddy("GET")
    routes = live_routes(config)
    frontend = target(routes["frontend"], "frontend")
    realtime = routes["realtime"]["handle"][0]
    if realtime == {"handler": "static_response", "status_code": 503,
                    "body": "Realtime is not available on this origin."}:
        path = records / f"{bootstrap_sha}.json"
        if path.exists():
            previous = json.loads(path.read_text())
        else:
            api, web = (inspect(name) for name in BOOTSTRAP[:2])
            web_env = selected_env(web, ("PORT", "FINNOR_OS_API_URL"))
            api_address = re.fullmatch(r"http://(127\.0\.0\.1:[1-9][0-9]{3,4})", web_env["FINNOR_OS_API_URL"])
            if not api_address or frontend != f"127.0.0.1:{web_env['PORT']}" or not etag:
                raise RuntimeError("The installed bootstrap slot differs from its owned routes")
            api_port = int(api_address[1].split(":")[1])
            wait_release(frontend, "/api/release", 200, bootstrap_sha)
            port, = fresh_ports(1)
            start_unavailable_realtime(BOOTSTRAP[2], api["Image"], port, bootstrap_sha, "aws-bootstrap-uncertified")
            previous = slot_record(bootstrap_sha, migration, (api_port, int(web_env["PORT"]), port), BOOTSTRAP)
            control.atomic_json(path, previous)
        slot = previous["slot"]
        if slot["frontend"] != frontend:
            raise RuntimeError("Bootstrap traffic no longer points to the recorded rollback frontend")
        wait_release(slot["realtime"], "/healthz", 503, bootstrap_sha)
        routes["realtime"]["handle"][0] = {
            "@id": control.IDS["realtime"], "handler": "reverse_proxy", "upstreams": [{"dial": slot["realtime"]}],
        }
        return previous, (config, etag)
    active_realtime = target(routes["realtime"], "realtime")
    matching = [record for path in records.glob("*.json") if
                (record := json.loads(path.read_text()))["slot"]["frontend"] == frontend
                and record["slot"]["realtime"] == active_realtime]
    if len(matching) != 1:
        raise RuntimeError("Caddy does not point to one registered previous slot")
    return matching[0], None


def established_connections(ports):
    for table in ("tcp", "tcp6"):
        for line in (Path("/proc/net") / table).read_text().splitlines()[1:]:
            fields = line.split()
            if fields[3] == "01" and any(int(addr.split(":")[-1], 16) in ports for addr in fields[1:3]):
                return True
    return False


def park_idle_standby(records, prepared, serving, parked):
    """Only the preceding release's idle fallback may make room for this rollout."""
    if not prepared.is_file():
        return
    prior = json.loads(prepared.read_text())
    plan = prior["plan"]
    live, idle = plan["candidate"], plan["previous"]
    if plan.get("displaced") or any(live[k] != serving[k] for k in (*control.ORIGINS, "commitSha")):
        return
    if len({slot[k] for slot in (live, idle) for k in control.ORIGINS}) != 6:
        return
    entries = [(path, json.loads(path.read_text())) for path in records.glob("*.json")]
    matches = [(path, row) for path, row in entries if all(
        row["slot"][k] == idle[k] for k in (*control.ORIGINS, "commitSha"))]
    if len(matches) != 1:
        return
    path, row = matches[0]
    sha = control.checked("[0-9a-f]{40}", idle["commitSha"])
    match = re.fullmatch(rf"{sha}-([0-9a-f]{{64}})\.json", path.name)
    if not match:
        return
    prefix = f"finnor-{sha[:12]}-{match[1][:16]}"
    names = {role: f"{prefix}-{role}" for role in control.ORIGINS}
    if row["containers"] != names or any(
            set(names.values()).intersection(other["containers"].values()) for file, other in entries if file != path):
        return
    running = set(docker("ps", "--format", "{{.Names}}").splitlines())
    if not set(names.values()) <= running or any(n.startswith(prefix + "-worker-") for n in running):
        return
    ports = {int(idle[k].split(":")[-1]) for k in control.ORIGINS}
    for role in ("frontend", "realtime", "api"):
        config = caddy("GET")[0]
        routes = live_routes(config)
        if any(target(routes[k], k) != live[k] for k in control.HOSTS) or any(
                idle[k] in json.dumps(config) for k in control.ORIGINS):
            raise RuntimeError("Standby routing changed during capacity check")
        if established_connections(ports):
            raise RuntimeError("Standby still has open connections")
        parked.append(names[role])
        docker("stop", "--time", "15", names[role], timeout=25)


def retired_listener_ids(registered, prefix, running):
    slot = registered["slot"]
    names = {role: f"{prefix}-{role}" for role in control.ORIGINS}
    workers = worker_names(prefix)
    if (registered["containers"] != names or registered.get("workers", []) not in ([], workers)
            or any(name in running for name in workers) or not all(name in running for name in names.values())):
        return []
    ids = []
    for role, name in names.items():
        cid = control.checked(control.SHA, running[name])
        container = inspect(cid)
        identity = selected_env(container, ("FINNOR_COMMIT_SHA", "FINNOR_ENVIRONMENT", "FINNOR_RELEASE_SOURCE"))
        if (container["Id"] != cid or container["Name"] != "/" + name or identity != {
                "FINNOR_COMMIT_SHA": slot["commitSha"], "FINNOR_ENVIRONMENT": "production",
                "FINNOR_RELEASE_SOURCE": "github-actions"}):
            return []
        port = slot[role].split(":")[1]
        env = selected_env(container, ("FINNOR_OS_API_URL", "PORT", "SSE_PORT"))
        if role == "frontend" and (env.get("PORT") != port or env.get("FINNOR_OS_API_URL") != "http://" + slot["api"]):
            return []
        if role == "realtime" and env.get("SSE_PORT", env.get("PORT")) != port:
            return []
        if role == "api" and container["Config"]["Cmd"][-2:] != ["--port", port]:
            return []
        ids.append(cid)
    return ids


def require_activation_memory(worker_mib, records, live, incoming, web):
    try:
        require_memory(worker_mib)
        return
    except InsufficientMemory:
        # Under the staging lock, only an already committed routing transaction
        # can establish which two generations must remain available.
        endpoints = selected_env(web, ("FINNOR_OS_API_URL", "CENTROPY_SSE_GATEWAY_URL"))
        if (endpoints.get("FINNOR_OS_API_URL") != "http://" + live["api"] or
                endpoints.get("CENTROPY_SSE_GATEWAY_URL") != "http://" + live["realtime"]):
            raise
        prepared = control.CONFIG / "prepared-activation.json"
        if not prepared.is_file():
            raise
        saved = json.loads(prepared.read_text())
        artifact = control.checked(control.SHA, saved.get("artifactIdentity"))
        plan = saved["plan"]
        journal = json.loads((control.STATE / "activation" / f"{artifact}.json").read_text())
        digest = hashlib.sha256(json.dumps(plan, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
        if (plan["schema"] != "finnor.ec2-traffic.v1" or plan["candidate"] != live or
                plan.get("hosts") != control.HOSTS or plan.get("ids") != control.IDS or
                journal.get("schema") != "finnor.ec2-traffic-receipt.v1" or journal.get("state") != "active" or
                journal.get("planDigest") != digest or journal.get("commitSha") != live["commitSha"] or
                journal.get("migrationHead") != live["migrationHead"]):
            raise
        protected = [live, plan["previous"]]
        if "displaced" in plan:
            protected.append(plan["displaced"])
        keep = {incoming, *(s["commitSha"] for s in protected)}
        addresses = {s[role] for s in protected for role in control.ORIGINS}
        config, etag = caddy("GET")
        routes = live_routes(config)
        if not etag or any(target(routes[role], role) != live[role] for role in control.HOSTS):
            raise
        running = dict(line.split() for line in docker("ps", "--no-trunc", "--format", "{{.Names}} {{.ID}}").splitlines())
        routing = json.dumps(config)
        for path in sorted(records.glob("*.json")):
            match = re.fullmatch(r"([0-9a-f]{40})-([0-9a-f]{64})\.json", path.name)
            if not match or match[1] in keep or path.is_symlink():
                continue
            entry = json.loads(path.read_text())
            slot = entry["slot"]
            listeners = {control.checked(r"127\.0\.0\.1:[1-9][0-9]{3,4}", slot[role]) for role in control.ORIGINS}
            if (slot["commitSha"] != match[1] or len(listeners) != 3 or addresses.intersection(listeners)
                    or any(":" + addr.split(":")[1] in routing for addr in listeners)):
                continue
            ids = retired_listener_ids(entry, f"finnor-{match[1][:12]}-{match[2][:16]}", running)
            if not ids:
                continue
            if established_connections({int(addr.split(":")[1]) for addr in listeners}):
                continue
            if caddy("GET") != (config, etag):
                raise RuntimeError("Caddy changed before retiring obsolete listeners")
            # Stop by immutable ID. Leave all files, containers and worker state intact.
            docker("stop", "--time", "20", *ids, timeout=75)
            try:
                require_memory(worker_mib)
                return
            except InsufficientMemory:
                continue
        raise


def cleanup_superseded(records, plan, config):
    routes = live_routes(config)
    protected = (plan["previous"], plan["candidate"])
    candidate = plan["candidate"]
    if any(target(routes[role], role) != candidate[role] for role in control.HOSTS):
        raise RuntimeError("Refusing slot cleanup while production routing differs from the activated candidate")
    commit = control.checked("[0-9a-f]{40}", candidate["commitSha"])
    slots = [(path, json.loads(path.read_text())) for path in records.glob("*.json")]
    protected_containers = {name for _, record in slots if record["slot"] in protected
                            for name in record["containers"].values()}
    for path, record in slots:
        matched = re.fullmatch(rf"{commit}-([0-9a-f]{{64}})\.json", path.name)
        if not matched or record["slot"] in protected:
            continue
        names = record["containers"]
        expected = {role: f"finnor-{commit[:12]}-{matched[1][:16]}-{role}" for role in control.ORIGINS}
        if names != expected or protected_containers.intersection(names.values()):
            raise RuntimeError("Refusing cleanup of containers without unique artifact ownership")
        extra = record.get("workers", [])
        if extra and extra != worker_names(f"finnor-{commit[:12]}-{matched[1][:16]}"):
            raise RuntimeError("Refusing cleanup of workers without unique artifact ownership")
        for name in [*names.values(), *extra]:
            if docker("ps", "-a", "--filter", f"name=^/{name}$", "--format", "{{.Names}}") == name:
                docker("rm", "-f", name)
        path.unlink()


def cleanup():
    record = json.loads((control.CONFIG / "prepared-activation.json").read_text())
    cleanup_superseded(control.CONFIG / "slots", record["plan"], caddy("GET")[0])


def activate(release_args):
    subprocess.run(["node", str(ROOT / "scripts/release/activate-prepared-ec2-release.mjs"), *release_args],
                   check=True, cwd=ROOT)


def restore_on_failure(previous, started, stopped):
    routes = live_routes(caddy("GET")[0])
    if any(target(routes[role], role) != previous[role] for role in control.HOSTS):
        return False
    for name in reversed(started):
        try:
            docker("rm", "-f", name)
        except RuntimeError:
            pass
    for name in stopped:
        docker("start", name)
    return True


# Protected stage and ARM64 publication from run 50313567169, attempt 1.
# The live build requires 0227. Rehearse the certified 0230 standby before switching.
DISPLACED_SHA = "08678b0a06c48fe648da22c3266d69b890ff6be9"
RECOVERY_HEAD = "postz_zzzzzzzzzzzzzzzzzz_0230_ic_artifact_packets.sql"
FALLBACK = (
    "4de9a533f4e5862dd869fcbd980b234996915df5",
    "a38afda2aac9a84a3c3934e7fc62802f05363a68cf694fee15569668791a002a",
    "sha256:582d5c63357dca0979786118341aa06641da74da185011f1af6b6c1965825cb7",
    "sha256:ae4cfc4c726c6e381a245e0c74d4d2e427ad9151effd4778fecb5c3db5ed1583",
    "bd0f3a97ae8ae3b82bebcf52e8b374202e8334f01df9d6629914a5d336939556",
    "2be8860c126737f3dd68f519d38caad3db0b521422e25d678d942ef18f643537",
)


def verify_tree(directory, expected):
    if directory.is_symlink() or not directory.is_dir():
        raise RuntimeError("Missing fallback tree")
    checksum = hashlib.sha256()
    for entry in sorted(directory.rglob("*")):
        mode = entry.lstat().st_mode
        if stat.S_ISLNK(mode):
            fingerprint = os.readlink(entry)
        elif stat.S_ISREG(mode):
            digest = hashlib.sha256()
            with entry.open("rb") as source:
                for block in iter(lambda: source.read(1024 * 1024), b""):
                    digest.update(block)
            fingerprint = digest.hexdigest()
        elif stat.S_ISDIR(mode):
            fingerprint = ""
        else:
            raise RuntimeError("Unsupported fallback file")
        record = [entry.relative_to(directory).as_posix(), mode, fingerprint]
        checksum.update(json.dumps(record, separators=(",", ":")).encode() + b"\n")
    if checksum.hexdigest() != expected:
        raise RuntimeError("The certified fallback frontend has changed")


def check_displaced(record, migration):
    slot = record["slot"]
    if (slot["migrationHead"] != "postz_zzzzzzzzzzzzzzz_0227_combined_work_wakes.sql"
            or slot["commitSha"] != DISPLACED_SHA or migration != RECOVERY_HEAD
            or len(record.get("workers", [])) != len(CLASSES)):
        raise RuntimeError("Unrecognized displaced release")
    body = read(slot["api"], "/api/ready", 503, timeout=20)
    checks = body["checks"]
    if (body.get("ok") is not False or body["provenance"]["commitSha"] != DISPLACED_SHA
            or {name for name, check in checks.items() if check.get("ok") is not True}
            != {"migrations", "migrationLedgerAcl"}
            or checks["migrations"]["detail"] != migration
            or checks["migrationLedgerAcl"]["detail"] != {"head": migration, "restricted": True}
            or not all(checks[name]["ok"] is True for name in (
                "database", "secrets", "modelRoutes", "productAuthority", "runtimeHeartbeat",
                "runtimeEpoch", "workerFleet", "runtimeRelease"))):
        raise RuntimeError("Live failure is not confined to the obsolete schema")


def qualify_fallback(record, image_id):
    slot = record["slot"]
    deadline = time.monotonic() + 110
    while True:
        body = read(slot["api"], "/api/ready", (200, 503), timeout=20)
        if body.get("ok") is True:
            break
        if time.monotonic() >= deadline:
            raise RuntimeError("The fallback never reached full readiness")
        time.sleep(2)
    for name in [record["containers"]["api"], record["containers"]["realtime"], *record["workers"]]:
        if inspect(name)["Image"] != image_id:
            raise RuntimeError("Uncertified fallback runtime")
    control.atomic_json(control.CONFIG / "previous-slot.json", slot)
    control.capture_readiness(slot)
    subprocess.run(["node", str(ROOT / "scripts/release/activate-prepared-ec2-release.mjs"),
                    "--verify-fallback"], check=True, cwd=ROOT, timeout=60)


def main():
    os.umask(0o077)
    prepare_release(sys.argv[1:])


def prepare_release(args, *, standby=False, replacement=None):
    commit, archive, digest, image_id, frontend_sha, frontend_tree = args
    contract = json.loads((ROOT / "infra/deployment/production.contract.json").read_text())
    release = contract["release"]
    disabled = release.get("ec2AiCapacity") == "disabled"
    full_sha = control.checked("[0-9a-f]{40}", commit)
    bootstrap_sha = control.checked("[0-9a-f]{40}", release["ec2BootstrapRollbackSha"])
    migration = control.checked("[a-z0-9][a-z0-9_-]*\\.sql", release["requiredMigrationHead"])
    if release.get("ec2AiDisabledRollbackSha") and not shutil.which("psql"):
        raise RuntimeError("Install the PostgreSQL client on the origin host before activation")
    image = f"ghcr.io/{contract['canonicalGit']['repository']}/runtime@{digest}"
    prepared = control.CONFIG / "prepared-activation.json"
    records = control.CONFIG / "slots"
    records.mkdir(mode=0o700, exist_ok=True)
    artifact = artifact_identity(full_sha, archive, digest, image_id, frontend_sha, frontend_tree)
    candidate_path = records / f"{full_sha}-{artifact}.json"
    if prepared.exists() and not standby and not replacement:
        record = json.loads(prepared.read_text())
        if (candidate_path.exists() and record.get("artifactIdentity") == artifact
                and preparation_matches(record, full_sha, archive, digest, image_id, frontend_sha, frontend_tree)):
            activate(args)
            return
        previous_artifact = record.get("artifactIdentity") or record["plan"]["candidate"]["commitSha"]
        journal = control.STATE / "activation" / f"{previous_artifact}.json"
        if journal.exists() and json.loads(journal.read_text())["state"] not in ("active", "reverted"):
            subprocess.run(["node", str(ROOT / "scripts/release/activate-prepared-ec2-release.mjs"),
                            "--recover-interrupted"], check=True, cwd=ROOT)
    directory = control.STATE / f"frontend-slots/{full_sha}-{frontend_sha}"
    receipt = json.loads((directory / "receipt.json").read_text())
    if (receipt["treeSha256"] != frontend_tree or receipt["commitSha"] != full_sha
            or receipt["sha256"] != frontend_sha or not (directory / "standalone/server.js").is_file()):
        raise RuntimeError("Missing certified standalone slot")
    if standby:
        if args != FALLBACK or candidate_path.exists():
            raise RuntimeError("Fallback slot is not available for a fresh rehearsal")
        verify_tree(directory / "standalone", frontend_tree)
    docker("pull", image, timeout=300)
    if docker("image", "inspect", "--format", "{{.Id}} {{.Os}}/{{.Architecture}}", image) != f"{image_id} linux/arm64":
        raise RuntimeError("Pulled runtime config does not match the certified ARM64 image")
    previous, migrate_caddy = previous_slot(records, bootstrap_sha, migration)
    displaced = None
    if replacement:
        displaced = previous["slot"]
        if displaced != replacement["displaced"] or migrate_caddy:
            raise RuntimeError("Live routing changed during fallback verification")
        previous = replacement["record"]
    elif previous["slot"]["commitSha"] == DISPLACED_SHA and migration == RECOVERY_HEAD and not standby:
        if disabled or migrate_caddy or full_sha in (DISPLACED_SHA, FALLBACK[0]):
            raise RuntimeError("Recovery requires a distinct enabled candidate")
        fallback = prepare_release(FALLBACK, standby=True)
        try:
            return prepare_release(args, replacement=fallback)
        except Exception:
            if restore_on_failure(fallback["displaced"], fallback["started"], fallback["stopped"]):
                fallback["path"].unlink(missing_ok=True)
            raise
    previous_disabled = (disabled or previous["slot"]["commitSha"] in
                         (bootstrap_sha, release.get("ec2AiDisabledRollbackSha")))
    if standby:
        check_displaced(previous, migration)
    else:
        previous["slot"]["migrationHead"] = migration
    previous_slot_file = control.CONFIG / "previous-slot.json"
    candidate_slot_file = control.CONFIG / "candidate-slot.json"
    control.atomic_json(previous_slot_file, previous["slot"])
    previous_slot_spec = control.slot(previous_slot_file)
    api, web = (inspect(previous["containers"][role]) for role in ("api", "frontend"))
    api_env, web_env = selected_env(api, API_ENV), selected_env(web, FRONTEND_ENV)
    bindings = tool_environments(contract, disabled)
    api_env = with_tools(api_env, bindings["API"])
    frontend_identity = frontend_deployment_id(web)
    if api_env.get("SECRETS_PROVIDER") != "aws-secrets-manager" or "FINNOR_API_INSTANCE_ID" not in api_env:
        raise RuntimeError("Previous slot does not have the expected managed API configuration")
    api_port, web_port, realtime_port = fresh_ports(3)
    prefix = f"finnor-{full_sha[:12]}-{artifact[:16]}"
    names = tuple(f"{prefix}-{role}" for role in control.ORIGINS)
    candidate = slot_record(full_sha, migration, (api_port, web_port, realtime_port), names)
    identity = release_env(full_sha, "github-actions", disabled)
    profiles = contract["topology"]["computePlane"]["classes"]
    old_workers = previous.get("workers", [])
    workers = [] if disabled else worker_names(prefix)
    if not disabled:
        api_env["FINNOR_SECRET_IDS"] = json.dumps({**json.loads(api_env["FINNOR_SECRET_IDS"]),
            "FINNOR_BEDROCK_MANTLE_API_KEY": "finnor/prod/bedrock-mantle-api-key"})
        api_env["FINNOR_LLM_TRANSPORT"] = "bedrock-mantle"
        worker_env = {key: api_env[key] for key in (
            "AWS_REGION", "AWS_EC2_METADATA_V1_DISABLED", "SUPABASE_URL", "REDIS_URL") if key in api_env}
        api_secrets = json.loads(api_env["FINNOR_SECRET_IDS"])
        worker_env.update({**identity, "PORT": "", "FINNOR_LLM_TRANSPORT": "bedrock-mantle", "SECRETS_PROVIDER": "aws-secrets-manager",
            "FINNOR_WORKER_RUNTIME": "ec2", "FINNOR_DB_POOL_MAX": "2", "FINNOR_SECRET_IDS": json.dumps({
                **{key: api_secrets[key] for key in ("REDIS_URL", "SUPABASE_SERVICE_ROLE_KEY") if key in api_secrets},
                "DATABASE_URL": contract["topology"]["worker"]["secretMap"]["DATABASE_URL"],
                "FINNOR_BEDROCK_MANTLE_API_KEY": "finnor/prod/bedrock-mantle-api-key",
            })})
        candidate["workers"] = workers
        sse_env = {**worker_env, **{key: api_env[key] for key in ("FINNOR_AUTH_PROVIDER",
                   "WORKOS_CLIENT_ID", "WORKOS_ISSUER", "WORKOS_ENVIRONMENT", "WORKOS_IDENTITY_BINDINGS") if key in api_env}}
        sse_secrets = {key: api_secrets[key] for key in (
            "WORKOS_API_KEY", "WORKOS_IDENTITY_BINDINGS", "SUPABASE_SERVICE_ROLE_KEY") if key in api_secrets}
        sse_env["FINNOR_SECRET_IDS"] = json.dumps({**sse_secrets,
            "DATABASE_URL": contract["topology"]["worker"]["secretMap"]["DATABASE_URL"]})
        if sse_env.get("FINNOR_AUTH_PROVIDER") == "workos" and "WORKOS_API_KEY" not in sse_secrets:
            raise RuntimeError("The realtime slot requires the managed WorkOS configuration")
    mounts = ["--mount", f"type=bind,src={directory / 'standalone'},dst=/app,readonly", "--workdir", "/app", "--user", "0:0"]
    web_command = web["Config"]["Cmd"]
    if web_command == ["node", "--import", "/opt/finnor-managed/preload.mjs", "server.js"]:
        managed = [mount for mount in web["Mounts"] if mount["Type"] == "bind"
                   and mount["Destination"] == "/opt/finnor-managed" and not mount["RW"]]
        if len(managed) != 1 or not (Path(managed[0]["Source"]) / "preload.mjs").is_file():
            raise RuntimeError("The verified frontend secret preload is missing")
        mounts.extend(("--mount", f"type=bind,src={managed[0]['Source']},dst=/opt/finnor-managed,readonly"))
    elif web_command != ["node", "server.js"]:
        raise RuntimeError("The previous frontend has an unsupported startup command")
    started = []
    stopped = []
    parked = []
    activation_started = False
    try:
        if not standby:
            captured = control.capture_readiness(previous_slot_spec, allow_degraded=previous_disabled)
            if (captured["status"] != (503 if previous_disabled else 200)
                    or captured["body"].get("checks", {}).get("migrations", {}).get("detail") != migration):
                raise RuntimeError("Previous slot did not prove the same production migration head")
        for name in old_workers:
            stopped.append(name)
            docker("stop", "--time", "120", name, timeout=130)
        if not disabled:
            worker_mib = sum(profiles[workload]["memory"] for workload in CLASSES)
            try:
                if standby or displaced or migrate_caddy or previous_disabled:
                    require_memory(worker_mib)
                else:
                    require_activation_memory(worker_mib, records, previous_slot_spec, full_sha, web)
            except InsufficientMemory:
                if standby or displaced or migrate_caddy:
                    raise
                origin = selected_env(web, ("FINNOR_OS_API_URL",)).get("FINNOR_OS_API_URL")
                if origin != "http://" + previous_slot_spec["api"]:
                    raise RuntimeError("Cannot establish the serving API before reclaiming standby memory")
                park_idle_standby(records, prepared, previous_slot_spec, parked)
                wait_for_reclaimed_memory(worker_mib)
        liveness = f"""node -e "fetch('http://127.0.0.1:{api_port}/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" """
        start(names[0], image, {**api_env, **identity, "FINNOR_DEPLOYMENT_ID": names[0]},
              ("node_modules/.bin/next", "start", "apps/api", "--hostname", "127.0.0.1", "--port", str(api_port)),
              ("--health-cmd", liveness.strip(), *memory_limit(API_MEMORY)))
        started.append(names[0])
        wait_release(candidate["slot"]["api"], "/api/health", 200, full_sha)
        if not disabled:
            readiness = read(candidate["slot"]["api"], "/api/ready", (200, 503), timeout=20)
            checks = readiness.get("checks", {})
            if (readiness.get("provenance", {}).get("commitSha") != full_sha
                    or any(checks.get(key, {}).get("ok") is not True for key in
                           ("secrets", "database", "migrations", "migrationLedgerAcl", "modelRoutes",
                            "productAuthority", "runtimeHeartbeat"))):
                raise RuntimeError("Candidate API failed dependency readiness before worker start")
        start(names[1], web["Image"], {**web_env, **identity, "FINNOR_DEPLOYMENT_ID": frontend_identity, "HOSTNAME": "127.0.0.1",
              "PORT": str(web_port), "FINNOR_OS_API_URL": f"http://127.0.0.1:{api_port}",
              "CENTROPY_SSE_GATEWAY_URL": f"http://127.0.0.1:{realtime_port}"}, web_command,
              (*mounts, *memory_limit(FRONTEND_MEMORY)))
        started.append(names[1])
        if disabled:
            start_unavailable_realtime(names[2], image, realtime_port, full_sha, "github-actions")
            started.append(names[2])
        else:
            start(names[2], image, {**sse_env, "SSE_PORT": str(realtime_port), "FINNOR_DEPLOYMENT_ID": names[2]},
                  ("node_modules/.bin/tsx", "apps/worker/src/sse-server.ts"), ("--no-healthcheck", *memory_limit(SSE_MEMORY)))
            started.append(names[2])
            wait_release(candidate["slot"]["realtime"], "/healthz", 200, full_sha)
            for workload, name in zip(CLASSES, workers):
                profile = profiles[workload]
                start(name, image, {**with_tools(worker_env, bindings[workload]), "FINNOR_WORKLOAD_CLASS": workload,
                      "FINNOR_DEPLOYMENT_ID": name, "FINNOR_WORKER_DEPLOYMENT_ID": name,
                      "WORKER_CONCURRENCY": str(profile["workerConcurrency"])},
                      ("node", "--import=tsx", "apps/worker/src/index.ts"),
                      ("--no-healthcheck", *memory_limit(profile["memory"])))
                started.append(name)
        wait_release(candidate["slot"]["frontend"], "/api/release", 200, full_sha)
        if standby:
            qualify_fallback(candidate, image_id)
            control.atomic_json(candidate_path, candidate)
            return {"record": candidate, "displaced": previous_slot_spec, "started": started,
                    "stopped": stopped, "path": candidate_path}
        control.atomic_json(candidate_slot_file, candidate["slot"])
        control.atomic_json(candidate_path, candidate)
        if migrate_caddy:
            config, etag = migrate_caddy
            caddy("PATCH", json.dumps(config), {"If-Match": etag, "Content-Type": "application/json"})
        control.prepare(previous_slot_spec, control.slot(candidate_slot_file), Namespace(
            frontend_sha=frontend_sha, web_sha=archive, image_digest=digest, image_id=image_id,
            api_container=names[0], realtime_container=names[2], artifact_identity=artifact,
            candidate_workers=workers, previous_workers=old_workers, displaced=displaced,
        ))
        activation_started = True
        activate(args)
    except Exception:
        if not activation_started:
            for name in reversed(started):
                try:
                    docker("rm", "-f", name)
                except RuntimeError:
                    pass
            if not displaced:
                for name in [*stopped, *reversed(parked)]:
                    docker("start", name)
            candidate_path.unlink(missing_ok=True)
        elif restore_on_failure(displaced or previous["slot"], started, [] if displaced else [*stopped, *reversed(parked)]):
            candidate_path.unlink(missing_ok=True)
        raise


if __name__ == "__main__":
    try:
        if sys.argv[1:] == ["--cleanup"]:
            cleanup()
        else:
            main()
    except (OSError, RuntimeError, ValueError, KeyError, subprocess.SubprocessError) as error:
        sys.exit(str(error))
