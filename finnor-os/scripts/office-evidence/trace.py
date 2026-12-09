"""Measure simultaneous Office, verifier and disposable database processes."""
import importlib.util
import json
import resource
import subprocess
import sys
import time
from pathlib import Path


def main():
    postgres, fixtures, out = sys.argv[1:4]
    directory = Path(out)
    assert not directory.exists()
    path = Path(__file__).resolve().parent.parent / "s6" / "process-accounting.py"
    spec = importlib.util.spec_from_file_location("accounting", path)
    accounting = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(accounting)
    program = [
        "node", "--expose-gc", "--import=tsx", "scripts/office-evidence/run.mts",
        fixtures, out,
    ]
    baseline = resource.getrusage(resource.RUSAGE_CHILDREN)
    start = time.monotonic()
    samples = []
    idle_at = None
    log_path = directory.with_suffix(".log")
    with log_path.open("x") as log:
        child = subprocess.Popen(program, stdout=log, stderr=subprocess.STDOUT)
        while child.poll() is None:
            if idle_at is None and (directory / "idle.json").exists():
                idle_at = time.monotonic() - start
            family = accounting.snapshot(child.pid)
            db = accounting.snapshot(int(postgres))
            if family and db:
                samples.append({
                    "ms": (time.monotonic() - start) * 1000,
                    "processes": family,
                    "database": db,
                    "combined": accounting.totals(family | db),
                })
            time.sleep(0.01)
    usage = resource.getrusage(resource.RUSAGE_CHILDREN)
    cpu_seconds = usage.ru_utime + usage.ru_stime - baseline.ru_utime - baseline.ru_stime
    directory.mkdir(mode=0o700, exist_ok=True)
    (directory / "native-trace.json").write_text(json.dumps({
        "intervalMs": 10, "exitCode": child.returncode,
        "idleDetectedMs": None if idle_at is None else idle_at * 1000,
        "completedChildCpuSeconds": cpu_seconds,
        "clock": "monotonic", "host": sys.platform, "samples": samples,
    }) + "\n")
    raise SystemExit(child.returncode)


if __name__ == "__main__":
    main()
