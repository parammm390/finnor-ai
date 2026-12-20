"""Compare the release bindings with current Virginia secret metadata. Never fetch values."""
import json
import runpy
import subprocess
import sys
from pathlib import Path


def aws(*args):
    return json.loads(subprocess.check_output(
        ["aws", "--region", "us-east-1", "--output", "json", "--no-cli-pager", *args], text=True))


def main():
    host = runpy.run_path(str(Path(__file__).with_name("prepare-activation.py")))
    contract = json.loads((host["ROOT"] / "infra/deployment/production.contract.json").read_text())
    profile = contract["release"]["deliveryProfiles"]["ec2"]
    if aws("sts", "get-caller-identity")["Account"] != profile["accountId"]:
        raise SystemExit("Wrong account for the Virginia origin")
    selected = host["tool_environments"](contract, False)
    enabled = {key for _, secrets in selected.values() for key in secrets}
    inventory = aws("secretsmanager", "list-secrets", "--filters", "Key=name,Values=finnor/prod/",
                    "--query", "SecretList[].{name:Name,versions:SecretVersionsToStages}")
    current = {row["name"] for row in inventory if any(
        "AWSCURRENT" in stages for stages in (row["versions"] or {}).values())}
    parameters = aws("ssm", "describe-parameters", "--parameter-filters",
                     "Key=Name,Option=BeginsWith,Values=/finnor/prod/tools/",
                     "--query", "Parameters[?Type=='SecureString' && Tier=='Standard'].[Name,Version]")
    pinned = profile.get("toolParameterVersions", {})
    print("Enabled tools", ", ".join(profile["enabledTools"]) or "none")
    missing = []
    for key in sorted(host["TOOL_KEYS"]):
        name = "finnor/prod/" + key.lower().replace("_", "-")
        present = name in current
        if key in pinned:
            name = "/finnor/prod/tools/" + key.lower().replace("_", "-")
            present = [name, pinned[key]] in parameters
        print(name, "current" if present else "missing", "required" if key in enabled else "off")
        if not present and key in enabled:
            missing.append(key)
    if missing:
        raise SystemExit("Missing required versions for " + ", ".join(missing))
    print("Metadata only. Instance access, provider authentication and customer consent require separate verification.")


if __name__ == "__main__":
    sys.dont_write_bytecode = True
    main()
