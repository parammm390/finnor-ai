import argparse
import json
import os
import re
import tempfile
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import urlopen

CONFIG = Path("/etc/finnor-release")
STATE = Path("/var/lib/finnor-release")
SOCKET = STATE / "caddy-admin/admin.sock"
HOSTS = {"frontend": "finnorai.com", "realtime": "realtime.finnorai.com"}
IDS = {role: f"finnor-production-{role}" for role in HOSTS}
SHA = r"[0-9a-f]{64}"
ORIGINS = ("api", "frontend", "realtime")


def checked(pattern, value):
    if not isinstance(value, str) or not re.fullmatch(pattern, value):
        raise ValueError("Invalid release slot or artifact input")
    return value


def slot(path):
    spec = json.loads(path.read_text())
    spec["commitSha"] = checked(r"[0-9a-f]{40}", spec["commitSha"])
    spec["migrationHead"] = checked(r"[a-z0-9][a-z0-9_-]*\.sql", spec["migrationHead"])
    for role in ORIGINS:
        address = checked(r"127\.0\.0\.1:[1-9][0-9]{0,4}", spec[role])
        if int(address.split(":")[1]) not in range(1024, 65536):
            raise ValueError("Slot services require unprivileged loopback ports")
    return {key: spec[key] for key in ("commitSha", "migrationHead", *ORIGINS)}


def caddy_config(active):
    routes = [
        {"match": [{"host": [host]}], "terminal": True, "handle": [
            {"@id": IDS[role], "handler": "reverse_proxy", "upstreams": [{"dial": active[role]}]}
        ]}
        for role, host in HOSTS.items()
    ]
    return {"admin": {"listen": "unix//admin/admin.sock"},
            "apps": {"http": {"servers": {"production": {"listen": [":443"], "routes": routes}}}}}


def atomic_json(path, contents):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as output:
        tmp = Path(output.name)
        try:
            json.dump(contents, output)
            output.flush()
            os.fsync(output.fileno())
            os.replace(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)


def initial_config(active):
    with (CONFIG / "caddy.json").open("x") as file:
        json.dump(caddy_config(active), file)


def capture_readiness(previous, allow_degraded=False):
    try:
        response = urlopen(f"http://{previous['api']}/api/ready", timeout=10)
    except HTTPError as error:
        if not allow_degraded or error.code != 503:
            raise
        response = error
    with response:
        readiness = json.load(response)
    result = {"slot": previous, "body": readiness, "status": response.code}
    atomic_json(CONFIG / "previous-readiness.json", result)
    return result


def prepare(previous, candidate, args):
    if previous["migrationHead"] != candidate["migrationHead"]:
        raise ValueError("Both slots must support the same migration head")
    if len({item[role] for item in (previous, candidate) for role in ORIGINS}) != 6:
        raise ValueError("Each slot requires distinct loopback listeners")
    commit = candidate["commitSha"]
    digest = checked(SHA, args.frontend_sha)
    location = Path("frontend-slots") / f"{commit}-{digest}"
    receipt = json.loads((STATE / location / "receipt.json").read_text())
    if (receipt["commitSha"], receipt["sha256"], receipt["relativeDirectory"]) != (
        commit, digest, str(location / "standalone")
    ):
        raise ValueError("Frontend receipt does not match the candidate slot")
    readiness = json.loads((CONFIG / "previous-readiness.json").read_text())
    if readiness["slot"] != previous:
        raise ValueError("Rollback readiness was recorded for a different slot")
    atomic_json(CONFIG / "prepared-activation.json", {
        "plan": {"schema": "finnor.ec2-traffic.v1", "hosts": HOSTS, "ids": IDS,
                 "previous": previous, "candidate": candidate, "migrationHead": candidate["migrationHead"],
                 **({"displaced": args.displaced} if getattr(args, "displaced", None) else {})},
        "previousReadiness": readiness["body"],
        "previousReadinessStatus": readiness.get("status", 200),
        "adminSocket": str(SOCKET),
        "apiContainer": checked(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}", args.api_container),
        "artifactIdentity": checked(SHA, args.artifact_identity) if getattr(args, "artifact_identity", None) else None,
        "realtimeContainer": checked(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}", args.realtime_container)
        if getattr(args, "realtime_container", None) else None,
        "candidateWorkers": getattr(args, "candidate_workers", []),
        "previousWorkers": getattr(args, "previous_workers", []),
        "staged": {
            "webSha256": checked(SHA, args.web_sha),
            "imageDigest": checked("sha256:" + SHA, args.image_digest),
            "imageId": checked("sha256:" + SHA, args.image_id),
            "frontendSlot": {"relativeDirectory": receipt["relativeDirectory"],
                             "treeSha256": checked(SHA, receipt["treeSha256"])},
        },
    })


def main():
    if os.geteuid() != 0:
        raise SystemExit("Release control files must be root-owned")
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("init-caddy").add_argument("active", type=Path)
    commands.add_parser("capture-readiness").add_argument("active", type=Path)
    candidate = commands.add_parser("prepare")
    candidate.add_argument("previous", type=Path)
    candidate.add_argument("candidate", type=Path)
    for name in ("frontend-sha", "web-sha", "image-digest", "image-id", "api-container"):
        candidate.add_argument(f"--{name}", required=True)
    args = parser.parse_args()
    if args.command == "init-caddy":
        initial_config(slot(args.active))
    elif args.command == "capture-readiness":
        capture_readiness(slot(args.active))
    else:
        prepare(slot(args.previous), slot(args.candidate), args)


if __name__ == "__main__":
    main()
