"""Validate and summarize the physical stop and crash observations."""
import argparse
import json
from pathlib import Path


def first(rows, kind, **match):
    return next(row for row in rows if row["kind"] == kind and all(row.get(key) == value for key, value in match.items()))


def cpu_ms(event):
    if "cumulativeCpu" in event:
        return sum(event["cumulativeCpu"].values()) / 1000
    if "cpu" in event and isinstance(event["cpu"], dict):
        return sum(event["cpu"].values()) / 1000
    return int(event.get("cumulativeCpuNs", event.get("cpuNs", 0))) / 1e6


def summarize(path):
    proof = json.loads(path.read_text())
    owner, events = proof["ownerEvents"], proof["events"]
    demand = first(events, "foreground_demand")
    seat = first(owner, "owner_ready")["seat"]
    native = seat["engines"][1]["pid"]
    fault = first(owner, "fault_boundary", pid=native)
    start = first(owner, "start", ticket=fault["ticket"])
    acknowledged = first(owner, "handback_ack")
    t0 = int(demand["observedNs"])
    ack = int(acknowledged["markedNs"])
    assert int(start["at"]) < int(fault["at"]) <= t0 <= ack
    assert demand["released"] is False
    if proof["mode"] == "slow":
        exit_ns = int(first(owner, "engine_exit", pid=native)["markedNs"])
        stop_ns = int(first(owner, "stop_signal")["at"])
        release_ns = int(first(owner, "local_release")["markedNs"])
        cancel_cpu_ms = 0.0
    else:
        assert first(events, "owner_died")["capacityStillHeld"]
        exit_record = first(events, "kernel_exit", pid=native)
        assert exit_record["oldState"] == "T"
        exit_ns = int(exit_record["exitObservedNs"])
        stop_ns = int(exit_record["signalAtNs"])
        release_ns = int(first(events, "independent_release")["observedNs"])
        cancel_cpu_ms = cpu_ms(next((row for row in events if row["kind"] == "reaper_cpu"), {}))
    assert ack <= stop_ns <= exit_ns <= release_ns
    verifier = first(events, "ready", cpu=2, engine="verifier")
    ready_ns = int(verifier["at"])
    assert release_ns <= ready_ns
    completed = [int(row["observedNs"]) for row in events if row["kind"] == "foreground_completed"]
    if completed:
        done_ms = (max(completed) - t0) / 1e6
    else:
        arrival = proof["t0"] + next(job["arrival"] for job in proof["original"] if job["workloadClass"] == "REALTIME")
        done_ms = max(float(job["completed_ms"]) - arrival for job in proof["jobs"] if job["name"].startswith(("realtime", "interactive")))
    assert done_ms >= (ready_ns - t0) / 1e6
    replacement = [row for row in events if row["kind"] == "ready" and row["cpu"] == 2]
    restarted = [row for row in events if row["kind"] == "result" and row["job"] == "heavy-1" and row["cursor"] == proof["originalCursor"]]
    assert proof["originalCursor"] == 1 and proof["oldRefused"] and len(replacement) == 2 and restarted
    return {"mode": proof["mode"], "ackMs": (ack - t0) / 1e6,
            "exitMs": (exit_ns - t0) / 1e6, "releaseMs": (release_ns - t0) / 1e6,
            "foregroundDoneMs": done_ms, "replacementReadyMs": (ready_ns - t0) / 1e6,
            "nativeHeldFromStartMs": (exit_ns - int(start["at"])) / 1e6,
            "signalToExitMs": (exit_ns - stop_ns) / 1e6,
            "lostNativeCpuMs": cpu_ms(fault), "restartUnitCpuMs": sum(map(cpu_ms, restarted)),
            "independentReaperCpuMs": cancel_cpu_ms, "replacementBootstrapCpuMs": sum(map(cpu_ms, replacement)),
            "cursor": proof["originalCursor"], "jobsOnTime": len(proof["jobs"])}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("proofs", nargs="+", type=Path)
    args = parser.parse_args()
    print(json.dumps([summarize(path) for path in args.proofs], indent=2))


if __name__ == "__main__":
    main()
