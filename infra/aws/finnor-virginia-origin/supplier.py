"""Pinned staging helper. Only the two supplier hosts may change."""
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import socket
import subprocess
import tarfile
import tempfile

BASE = Path("/var/lib/finnor-release")
ADMIN = BASE / "caddy-admin"
CODE = Path("/opt/finnor-supplier")
UNITS = Path("/etc/systemd/system")
HOST = {"app": "supplier-canary.finnorai.com", "auth": "supplier-auth.finnorai.com"}
ROUTES = "/config/apps/http/servers/production/routes"
SLOT = r"[a-f0-9]{24}"


class Admin(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(10)
        self.sock.connect(str(ADMIN / "admin.sock"))


def request(method, routes=None, etag=None):
    conn = Admin("localhost", timeout=10)
    try:
        headers = {"Content-Type": "application/json"}
        if etag:
            headers["If-Match"] = etag
        conn.request(method, ROUTES, json.dumps(routes) if routes is not None else None, headers)
        res = conn.getresponse()
        data = res.read()
        if res.status not in (200, 204):
            raise RuntimeError("Proxy rejected supplier change: HTTP " + str(res.status))
        if method == "GET":
            tag = res.getheader("Etag")
            if not tag:
                raise RuntimeError("Missing proxy concurrency token")
            return json.loads(data), tag
    finally:
        conn.close()


def pair(slot, preview=False):
    if not slot:
        return []
    if not re.fullmatch(SLOT, slot):
        raise ValueError("Invalid supplier slot")
    routes = []
    for role, host in HOST.items():
        match = {"host": [host]}
        if preview:
            match["header"] = {"X-Finnor-Candidate": [slot]}
        routes.append({"@id": "supplier-" + ("preview-" if preview else "live-") + role,
                       "match": [match], "terminal": True, "handle": [{"handler": "reverse_proxy",
                       "upstreams": [{"dial": f"unix//admin/{slot}-{role}.sock"}]}]})
    return routes


def split_routes(routes):
    core, known = [], []
    slots = {}
    for route in routes:
        name = route.get("@id", "")
        if name.startswith("supplier-"):
            dial = route["handle"][0]["upstreams"][0]["dial"]
            match = re.fullmatch(r"unix//admin/(" + SLOT + r")-(app|auth)\.sock", dial)
            if not match:
                raise ValueError("Unrecognized supplier upstream")
            slots[name.startswith("supplier-preview-")] = match.group(1)
            known.append(route)
        else:
            for matcher in route.get("match", []):
                if set(matcher.get("host", [])) & set(HOST.values()):
                    raise ValueError("Unmanaged supplier route")
            core.append(route)
    live, preview = slots.get(False), slots.get(True)
    hosts = {host for route in core for matcher in route.get("match", []) for host in matcher.get("host", [])}
    if not {"finnorai.com", "realtime.finnorai.com"} <= hosts or known != pair(preview, True) + pair(live):
        raise ValueError("Unexpected or partial supplier routing")
    return core, live, preview


def write(path, data, mode=0o600):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
        out.write(data)
        os.fchmod(out.fileno(), mode)
        os.fsync(out.fileno())
    os.replace(out.name, path)


def systemctl(*args):
    subprocess.run(["systemctl", *args], check=True, timeout=30, stdout=subprocess.DEVNULL)


def install(archive, slot, commit, hashes):
    runtime = subprocess.check_output(["/usr/local/bin/node", "--version"], timeout=8, text=True).strip()
    if runtime != "v22.22.3":
        raise ValueError("Supplier runtime differs from the certified Node build")
    CODE.mkdir(exist_ok=True, mode=0o755)
    CODE.chmod(0o755)
    root = CODE / slot
    root.mkdir(exist_ok=True)
    (root / "api").mkdir(exist_ok=True)
    for directory in (root, root / "api"):
        directory.chmod(0o755)
    with tarfile.open(archive, "r:") as bundle, tarfile.open(fileobj=bundle.extractfile("source.tar.gz"), mode="r:gz") as src:
        for name in ("ec2.mjs", "api/index.mjs"):
            entry = src.getmember("finnor-os/apps/supplier-canary/" + name)
            if not entry.isfile() or entry.size > 65536:
                raise ValueError("Invalid supplier module")
            write(root / name, src.extractfile(entry).read(), 0o644)
    key = BASE / ("supplier-" + slot + ".key")
    if not key.exists():
        write(key, secrets.token_hex(32).encode())
    sockets = []
    for role in HOST:
        unit = "finnor-supplier-" + slot + "-" + role
        config = {"role": role, "slot": slot, "commit": commit, "signingKey": key.read_text(), "accessHash": hashes[role]}
        if role == "auth":
            config["passwordHash"] = hashes["password"]
        write(BASE / (unit + ".json"), json.dumps(config).encode())
        write(UNITS / (unit + ".socket"), f"""[Socket]
ListenStream={ADMIN}/{slot}-{role}.sock
SocketMode=0600
RemoveOnStop=yes
Backlog=32
[Install]
WantedBy=sockets.target
""".encode(), 0o644)
        write(UNITS / (unit + ".service"), f"""[Service]
DynamicUser=yes
LoadCredential=config:{BASE}/{unit}.json
ExecStart=/usr/local/bin/node --max-old-space-size=48 {root}/ec2.mjs
NoNewPrivileges=yes
PrivateNetwork=yes
PrivateDevices=yes
PrivateTmp=yes
ProtectHome=yes
ProtectSystem=strict
ProtectKernelTunables=yes
ProtectControlGroups=yes
ProtectKernelModules=yes
RestrictAddressFamilies=AF_UNIX
CapabilityBoundingSet=
MemoryMax=128M
CPUQuota=20%
TasksMax=24
UMask=0077
""".encode(), 0o644)
        sockets.append(unit + ".socket")
    systemctl("daemon-reload")
    systemctl("enable", "--now", *sockets)
    for role in HOST:
        systemctl("is-active", f"finnor-supplier-{slot}-{role}.socket")


def retire(slot):
    if not slot or not re.fullmatch(SLOT, slot):
        return
    for role in HOST:
        unit = "finnor-supplier-" + slot + "-" + role
        if (UNITS / (unit + ".socket")).exists():
            systemctl("disable", "--now", unit + ".socket")
            systemctl("stop", unit + ".service")
        for path in (UNITS / (unit + ".socket"), UNITS / (unit + ".service"), BASE / (unit + ".json")):
            path.unlink(missing_ok=True)
    for name in ("api/index.mjs", "ec2.mjs"):
        (CODE / slot / name).unlink(missing_ok=True)
    for directory in (CODE / slot / "api", CODE / slot):
        if directory.exists():
            directory.rmdir()
    (BASE / ("supplier-" + slot + ".key")).unlink(missing_ok=True)
    systemctl("daemon-reload")


def publish(archive, commit, artifact, phase, hashes):
    if phase not in ("prepare", "promote", "revert") or set(hashes) != {"app", "auth", "password"} or \
            len(set(hashes.values())) != 3 or not all(re.fullmatch("[0-9a-f]{64}", h) for h in hashes.values()):
        raise ValueError("Invalid supplier request")
    slot = hashlib.sha256((artifact + hashes["app"] + hashes["auth"] + hashes["password"]).encode()).hexdigest()[:24]
    routes, etag = request("GET")
    core, live, preview = split_routes(routes)
    history = BASE / "supplier-rollback.json"
    record = json.loads(history.read_text()) if history.exists() else {}
    if phase == "prepare":
        if slot == live:
            return {"slot": slot, "phase": "current"}
        try:
            install(archive, slot, commit, hashes)
        except Exception:
            if slot not in (preview, record.get("previous")):
                retire(slot)
            raise
        desired = pair(slot, True) + pair(live) + core
    elif phase == "promote":
        if preview != slot or slot == live:
            raise ValueError("Verified candidate no longer staged")
        write(history, json.dumps({"slot": slot, "previous": live}).encode())
        desired = pair(slot) + core
    else:
        if preview == slot:
            desired = pair(live) + core
        elif live == slot and record.get("slot") == slot and not preview:
            desired = pair(record["previous"]) + core
        else:
            raise ValueError("Stale supplier rollback")
    if desired != routes:
        request("PATCH", desired, etag)
    if request("GET")[0] != desired:
        raise RuntimeError("Unexpected proxy readback")
    if phase == "prepare" and preview and preview not in (slot, live):
        retire(preview)
    if phase == "promote" and record.get("previous") not in (slot, live):
        retire(record.get("previous"))
    if phase == "revert":
        retire(slot)
    return {"slot": slot, "phase": phase}
