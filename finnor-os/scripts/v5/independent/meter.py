"""Per-command local charges. Keep failures and the external log hashes."""
import hashlib
import json
import os
from pathlib import Path
import resource
import subprocess
import sys
import time

out = Path(sys.argv[1])
name, *command = sys.argv[2:]
start = time.time_ns()
clock = time.monotonic_ns()
paths = [out / name, out / (name + ".stderr")]
with paths[0].open("xb") as stdout, paths[1].open("xb") as stderr:
    code = subprocess.run(command, stdout=stdout, stderr=stderr, check=False).returncode
usage = resource.getrusage(resource.RUSAGE_CHILDREN)
row = dict(name=name, command=[s.replace(str(out), "$OUT").replace(os.getcwd(), "$OS") for s in command],
           startedNs=str(start), elapsedMs=(time.monotonic_ns()-clock)/1e6,
           cpuSeconds=usage.ru_utime+usage.ru_stime, maxrssKiB=usage.ru_maxrss,
           inputBlocks=usage.ru_inblock, outputBlocks=usage.ru_oublock, exit=code,
           hashes=[hashlib.sha256(p.read_bytes()).hexdigest() for p in paths])
with (out / "costs.ndjson").open("a", encoding="utf-8") as records:
    print(json.dumps(row), file=records, flush=True)
sys.exit(code if code >= 0 else 128-code)
