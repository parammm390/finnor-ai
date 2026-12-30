"""Frozen, one-period-at-a-time replay of the alternative retrieval implementation."""
import hashlib
import json
import math
from pathlib import Path
import selectors
import subprocess
import sys
import time

root = Path(__file__).resolve().parent
image = "node@sha256:e58326d0d441090181ac150dc2078d3e2cf6a0d42e809aebba3ef5880935ffdd"


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def verify_lock():
    manifest = json.loads((root/"lock.json").read_text())
    for name, expected in manifest.items():
        if digest(root/name) != expected:
            raise ValueError(f"unreviewed revision of {name}")


def evaluate(report):
    # Read-only image, no volumes, no GPU, no host environment forwarded.
    command = ["docker", "run", "--rm", "-i", "--init", "--network=none", "--read-only",
               "--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit=20", "--memory=128m",
               "--memory-swap=128m", "--cpus=1", "--user=65534:65534", "--entrypoint=/bin/busybox", image,
               "timeout", "-s", "KILL", "30", "node", "--max-old-space-size=64", "--permission",
               "--input-type=module", "-e", (root/"indexed.mjs").read_text()]
    evidence = {}
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0) as child:
        with selectors.DefaultSelector() as watch:
            watch.register(child.stdout, selectors.EVENT_READ)
            deadline = time.monotonic()+45
            try:
                for family in ["historical", "delayed", "controlled"]:
                    tape = report[family]["rows"]
                    pending = []
                    outputs = hashlib.sha256()
                    comparisons = 0
                    for i, row in enumerate(tape):
                        before = time.monotonic()
                        releases = []
                        pending = [j for j in pending if j >= i-256]
                        for j in pending[:]:
                            earlier = tape[j]
                            if earlier["result"]["known"] < row["at"]:
                                releases.append([j, features(earlier), int(earlier["result"]["marginBps"] > 0)])
                                pending.remove(j)
                        pending.append(i)
                        # The next example is not sent until the reply has been checked.
                        request = dict(restart=i == 0, current=features(row), releases=releases)
                        child.stdin.write((json.dumps(request)+"\n").encode())
                        if not watch.select(min(10 if i else 30, max(0,deadline-time.monotonic()))):
                            raise TimeoutError("candidate exceeded the evaluation budget")
                        line = child.stdout.readline(1025)
                        if not line.endswith(b"\n") or len(line)>1024 or time.monotonic()>deadline:
                            raise ValueError("missing or oversized response")
                        if i and time.monotonic()-before > 10:
                            raise TimeoutError("candidate step exceeded ten seconds")
                        result = json.loads(line)
                        if set(result) != set(row["predictions"]):
                            raise ValueError("incomplete prediction")
                        for arm, expected in row["predictions"].items():
                            if type(result[arm]) not in (int,float) or not math.isfinite(result[arm]) or abs(result[arm]-expected)>1e-12:
                                raise ValueError(f"retrieval mismatch {family} {arm} {i}")
                            comparisons += 1
                        outputs.update(line)
                    evidence[family] = dict(verifiedPredictions=comparisons, digest=outputs.hexdigest())
                child.stdin.close()
                if child.wait(timeout=5) or child.stdout.read(1):
                    raise ValueError("unexpected termination")
            finally:
                if not child.stdin.closed:
                    child.stdin.close()
                if child.poll() is None:
                    child.kill()
    return evidence


def features(r):
    return [r["p"],r["regime"],r["risk"]]


if __name__ == "__main__":
    verify_lock()
    subprocess.run([sys.executable, str(root/"check.py"), *sys.argv[1:3]], check=True, stdout=sys.stderr)
    report = json.loads(Path(sys.argv[2]).read_bytes())
    proof = evaluate(report)
    verify_lock()
    print(json.dumps(dict(candidate=digest(root/"indexed.mjs"), image=image, results=proof, model="indexed-window-v1",
                          qualification="RETRIEVAL_EQUIVALENCE_ONLY", authorized=False, promotion="DISABLED",
                          rollback="discard candidate, retain capital-replay-1"),indent=2))
