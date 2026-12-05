#!/usr/bin/env python3
"""Launch equivalent disposable qualification batches and meter the process trees."""
import argparse
import ctypes
import hashlib
from itertools import zip_longest
import json
import os
from pathlib import Path
import resource
import shutil
import signal
import struct
import subprocess
import tempfile
import time

HERE = Path(__file__).resolve().parent
EPOCH_MS = 1796083200000  # 2026-12-01T00:00:00Z


def cpu():
    usage = [resource.getrusage(who) for who in (resource.RUSAGE_SELF, resource.RUSAGE_CHILDREN)]
    return sum(item.ru_utime + item.ru_stime for item in usage)


def reap(group):
    # Include orphaned compiler or worker subprocesses in the stage that used them.
    deadline = time.monotonic() + 5
    while True:
        try:
            child, _ = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return
        if child == 0:
            if time.monotonic() >= deadline:
                try:
                    os.killpg(group, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                deadline = float("inf")
            time.sleep(0.01)


def run_stage(command, directory, env, log):
    start_cpu, start_wall = cpu(), time.monotonic()
    with subprocess.Popen(command, cwd=directory, env=env, stdout=log,
                          stderr=subprocess.STDOUT, start_new_session=True) as child:
        try:
            status = child.wait(timeout=300)
        except subprocess.TimeoutExpired:
            os.killpg(child.pid, signal.SIGKILL)
            status = child.wait()
        reap(child.pid)
    return {"exit": status, "cpuSeconds": cpu() - start_cpu,
            "wallSeconds": time.monotonic() - start_wall}


def first_difference(full, fork):
    full = full or {"frames": []}
    fork = fork or {"frames": []}
    new = [frame for frame in fork["frames"] if frame["boundary"] != "restore-verified"]
    for index, (a, b) in enumerate(zip_longest(full["frames"], new)):
        if a is None or b is None or a["boundary"] != b["boundary"]:
            return {"frameIndex": index, "full": a, "fork": b}
        for row, (before, after) in enumerate(zip_longest(a["transitions"], b["transitions"])):
            if before != after:
                return {"boundary": a["boundary"], "transitionIndex": row,
                        "full": before, "fork": after}
    return None


def verify_image(image, src):
    manifest_bytes = (image / "manifest.json").read_bytes()
    manifest = json.loads(manifest_bytes)
    if manifest["schema"] != 1:
        raise ValueError("Unsupported runtime image")
    for entry in manifest["files"]:
        if Path(entry["file"]).name != entry["file"]:
            raise ValueError("Invalid runtime image entry")
        if hashlib.sha256((image / entry["file"]).read_bytes()).hexdigest() != entry["sha256"]:
            raise ValueError(f"Runtime image changed: {entry['file']}")
    for file, expected in manifest["sources"]:
        path = src / file
        if not path.resolve().is_relative_to(src) or hashlib.sha256(path.read_bytes()).hexdigest() != expected:
            raise ValueError(f"Runtime source changed: {file}")
    return hashlib.sha256(manifest_bytes).hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--node", default=shutil.which("node"))
    parser.add_argument("--cases", type=Path, default=HERE / "cases.json")
    parser.add_argument("--runtime", choices=("compiled", "source"), default="compiled",
                        help="Compile once for the batch or load the source with tsx in each process.")
    parser.add_argument("--verify-only", action="store_true",
                        help="Require verified equivalence and report CPU without applying the ratio gate.")
    parser.add_argument("--reverse", action="store_true", help="Measure the fork before the unforked runner.")
    args = parser.parse_args()
    output = args.out.resolve()
    src = HERE.parents[1]
    cases = args.cases.resolve(strict=True)
    node = Path(args.node).resolve(strict=True)
    cpus = sorted(os.sched_getaffinity(0))[:4]
    os.sched_setaffinity(0, cpus)
    output.mkdir(mode=0o700, exist_ok=False)
    # PR_SET_CHILD_SUBREAPER makes wait/rusage include descendants of a killed worker.
    if ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), "cannot account for descendant CPU")
    started = cpu()
    measurements = {}
    modes = {}
    mode_order = ["fork", "full"] if args.reverse else ["full", "fork"]
    differences = []
    expected = []
    with tempfile.TemporaryDirectory(prefix="finnor-qualification-") as directory:
        run = Path(directory)
        clock = run / "clock"
        clock.write_bytes(struct.pack("<q", EPOCH_MS))
        env = {
            "PATH": "/usr/bin:/bin", "LC_ALL": "C.UTF-8", "TZ": "UTC",
            "TMPDIR": directory, "NODE_ENV": "test",
            "TSX_TSCONFIG_PATH": str(src / "tsconfig.json"),
            "NODE_COMPILE_CACHE": str(run / "node-cache"),
        }
        clock_library = run / "clock.so"
        with (output / "runner.log").open("wb") as log:
            measurements["clockBuild"] = run_stage(
                ["cc", "-shared", "-fPIC", "-O2", "-Wall", "-Wextra", "-Werror",
                 "-o", str(clock_library), str(HERE / "clock.c"), "-ldl"], src, env, log
            )
            if measurements["clockBuild"]["exit"] != 0:
                raise SystemExit("Fixture clock build failed. See runner.log.")
            env.update({"LD_PRELOAD": str(clock_library), "FINNOR_FORK_CLOCK_FILE": str(clock)})
            if args.runtime == "compiled":
                image = run / "image"
                measurements["runtimeBuild"] = run_stage(
                    [str(node), str(HERE / "build-runtime.mjs"), str(image)], src, env, log)
                if measurements["runtimeBuild"]["exit"] != 0:
                    raise SystemExit("Runtime image build failed. See runner.log.")
                image_digest = verify_image(image, src)
                env["FINNOR_QUALIFICATION_IMAGE"] = str(image)
                shutil.copyfile(image / "manifest.json", output / "runtime-image.json")
                entry = [str(image / "run.mjs")]
            else:
                entry = ["--import=tsx", str(HERE / "run.mts")]
            command = [str(node), *entry, directory, str(output), str(cases)]
            measurements["registration"] = run_stage([*command, "registration"], src, env, log)
            registration = output / "registered-inputs.json"
            if measurements["registration"]["exit"] == 0 and registration.is_file():
                registered_bytes = registration.read_bytes()
                registered_digest = hashlib.sha256(registered_bytes).hexdigest()
                expected = json.loads(registered_bytes)["inputs"]["cases"]
                for mode in mode_order:
                    measurements[mode] = run_stage([*command, mode, registered_digest], src, env, log)
                    path = output / f"{mode}-mode.json"
                    if path.is_file():
                        modes[mode] = json.loads(path.read_text())
            if args.runtime == "compiled" and verify_image(image, src) != image_digest:
                raise SystemExit("Runtime image manifest changed.")

    required = ["registered-inputs.json", "environment.json", "checkpoint.json"]
    for mode in mode_order:
        required.extend([f"{mode}-mode.json", *(f"{mode}-{case['id']}.json" for case in expected)])
    missing_evidence = [name for name in required if not (output / name).is_file()]
    passed = bool(expected) and not missing_evidence and all(
        phase in measurements and measurements[phase]["exit"] == 0 for phase in ("registration", "full", "fork"))
    data = {"schema": 1, "modes": modes, "measurementOrder": mode_order, "runtime": args.runtime,
            "missingEvidence": missing_evidence}
    if expected and all(mode in modes for mode in mode_order):
        case_ids = [case["id"] for case in expected]
        passed = passed and all([case["id"] for case in result["cases"]] == case_ids for result in modes.values())
        index = {mode: {case["id"]: case for case in result["cases"]} for mode, result in modes.items()}
        for case in expected:
            case_id = case["id"]
            full = index["full"].get(case_id)
            fork = index["fork"].get(case_id)
            differences.append({
                "id": case_id, "full": bool(full and full["passed"]), "fork": bool(fork and fork["passed"]),
                "firstDifference": first_difference(full, fork),
            })
        n = len(differences)
        p = modes["full"]["prefixCpuSeconds"] / n
        s = sum(case["suffixCpuSeconds"] for case in modes["full"]["cases"]) / n
        data.update(n=n, p=p, s=s, differences=differences,
                    idealReuseGainUsingMeanSuffix=n * (p + s) / (p + n * s) if p + s else None)
        passed = passed and all(row["full"] and row["fork"] and row["firstDifference"] is None
                                for row in differences)
    data["verificationPassed"] = passed
    total_cpu = cpu() - started
    standalone = sum(measurements[mode]["cpuSeconds"] for mode in mode_order if mode in measurements)
    # Charge the clock build, shared fixture preparation, coordinator, comparison,
    # output overhead and final cleanup in full to both independently scored modes.
    shared = total_cpu - standalone
    report = {
        "phaseCpu": measurements, "sharedCpuSecondsChargedToEach": shared,
        "wholeInvocationCpuSeconds": total_cpu, "cpuAffinity": cpus,
        "clockTicksPerSecond": os.sysconf("SC_CLK_TCK"), "linux": os.uname().release,
    }
    if all(mode in measurements for mode in mode_order):
        totals = {mode: shared + measurements[mode]["cpuSeconds"] for mode in mode_order}
        report.update(totalCpuSeconds=totals, actualGain=totals["full"] / totals["fork"],
                      meets100xCpu=passed and totals["fork"] * 100 <= totals["full"])
    data["qualificationPassed"] = bool(report.get("meets100xCpu"))
    data["measurement"] = report
    result_path = output / "qualification.json"
    result_path.write_text(json.dumps(data, indent=2) + "\n")
    print(json.dumps({"verificationPassed": passed, "qualificationPassed": data["qualificationPassed"],
                      "missingEvidence": missing_evidence,
                      **report, "evidence": str(result_path)}, indent=2))
    if not passed or (not args.verify_only and not data["qualificationPassed"]):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
