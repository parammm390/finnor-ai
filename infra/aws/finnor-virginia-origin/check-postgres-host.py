"""Read-only feasibility survey. Run on the Virginia origin with existing AWS read access.
Does not create resources, change the database, stop workers, or authorize a cutover.
"""
import json
from pathlib import Path
import re
import runpy
import shutil
import subprocess
import sys


def aws(region, *args):
    result = subprocess.run(["aws", "--region", region, "--output", "json", "--no-cli-pager", *args],
                            capture_output=True, text=True, timeout=20, check=True)
    return json.loads(result.stdout)


def survey(contract, activation, instance, available_mib, read=aws):
    profile = contract["release"]["deliveryProfiles"]["ec2"]
    target = profile["missingPlanPushTarget"]
    region = target["region"]
    if region != "us-east-1" or instance != target["instanceId"]:
        raise ValueError("Expected the existing Virginia release instance")
    if read(region, "sts", "get-caller-identity")["Account"] != profile["accountId"]:
        raise ValueError("Wrong AWS account")
    reservations = read(region, "ec2", "describe-instances", "--instance-ids", instance)["Reservations"]
    machine, = [item for r in reservations for item in r["Instances"]]
    if (machine["InstanceId"] != instance or machine["State"]["Name"] != "running"
            or machine["Architecture"] != "arm64"):
        raise ValueError("Expected the running ARM64 origin")
    volumes = read(region, "ec2", "describe-volumes", "--filters",
                   "Name=attachment.instance-id,Values=" + instance)["Volumes"]
    disks = []
    for volume in volumes:
        for a in volume["Attachments"]:
            if a["InstanceId"] == instance and a["State"] == "attached":
                disks.append(dict(device=a["Device"], encrypted=volume["Encrypted"],
                                  sizeGiB=volume["Size"], deleteOnTermination=a["DeleteOnTermination"]))
    classes = contract["topology"]["computePlane"]["classes"]
    required = sum(classes[c]["memory"] for c in activation["CLASSES"])
    required += sum(activation[k] for k in ("API_MEMORY", "FRONTEND_MEMORY", "SSE_MEMORY", "HEADROOM"))
    if type(available_mib) is not int or available_mib <= 0:
        raise ValueError("Missing memory observation")
    plan = read(region, "freetier", "get-account-plan-state")
    return dict(instance=instance, instanceType=machine["InstanceType"], volumes=disks,
                accountPlan=plan.get("accountPlanType"), planStatus=plan.get("accountPlanStatus"),
                availableMiB=available_mib, releaseMinimumMiB=required,
                currentSurplusMiB=available_mib-required, cutoverAuthorized=False)


def main():
    activation = runpy.run_path(str(Path(__file__).with_name("prepare-activation.py")))
    contract = json.loads((activation["ROOT"] / "infra/deployment/production.contract.json").read_text())
    instance = Path("/var/lib/cloud/data/instance-id").read_text().strip()
    match = re.search(r"^MemAvailable:\s+(\d+) kB$", Path("/proc/meminfo").read_text(), re.M)
    evidence = survey(contract, activation, instance, int(match[1]) // 1024 if match else None)
    evidence["filesystems"] = [dict(path=path, freeBytes=shutil.disk_usage(path).free)
                               for path in ("/", "/var/lib", "/var/lib/postgresql") if Path(path).is_dir()]
    print(json.dumps(evidence, indent=2))


if __name__ == "__main__":
    sys.dont_write_bytecode = True
    try:
        main()
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as exc:
        sys.exit("Incomplete host survey. No cutover. " + type(exc).__name__)
