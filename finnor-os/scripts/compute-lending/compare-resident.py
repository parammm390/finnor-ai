"""Score the retained replay definition using issued work and engine timestamps."""
import argparse
import bisect
import csv
from collections import Counter
import json
import math
from pathlib import Path

CLASSES = ("REALTIME", "INTERACTIVE", "BACKGROUND", "HEAVY")


def load(path):
    return json.loads(path.read_text())


def raw_baseline(root, pair):
    scenario = "score-bursts" if pair.startswith("bursts") else "final-" + pair.split("-")[0]
    directory = root / "replay" / scenario / (pair + "-baseline")
    data = load(directory / "arm.json")
    seat = load(directory.parent / "inputs.json")["metadata"]["reserveSlot"]
    by_pid = {}
    spans = []
    for file in directory.glob("*.ndjson"):
        for row in map(json.loads, file.read_text().splitlines()):
            kind = row["kind"]
            if kind == "started":
                by_pid[row["pid"]] = row
            if kind == "reaped":
                first = by_pid.pop(row["pid"])
                if first["cpu"] == seat:
                    spans.append(tuple(int(record["monoNs"]) / 1e6 - data["beginMono"] for record in (first, row)))
    assert not by_pid
    samples = [(row["at"] - data["beginMono"], row["eligibleHeavy"]) for row in data["events"] if row["kind"] == "sample"]
    plan = {row["id"]: row for row in data["plan"]}
    jobs = {row["name"]: row for row in data["jobs"]}
    return data, plan, jobs, spans, samples


def candidate(path):
    data = load(path)
    plan = {row["id"]: row for row in data["plan"]}
    jobs = {row["name"]: row for row in data["jobs"]}
    origin = int(data["epochNs"])
    def elapsed(event):
        return (int(event.get("at", event["observedNs"])) - origin) / 1e6
    end = {}
    spans = []
    issued = {}
    cpu = Counter()
    rss = 0
    for event in data["events"]:
        kind = event["kind"]
        if kind == "start":
            issued[event["ticket"]] = event
        if kind == "result" or (kind == "error" and event["ticket"] in issued):
            first = issued.pop(event["ticket"])
            assert first["job"] == event["job"] and first["fence"] == event["fence"]
            span = (elapsed(first), elapsed(event), first["seat"], first["job"], first["tenant"], first["pid"],
                    first["fence"], first.get("seatLeaseFence"))
            assert span[0] <= span[1]
            assert span[0] >= plan[first["job"]]["arrival"], (span, "Engine ran before the frozen arrival")
            spans.append(span)
            if kind == "result":
                end[first["job"]] = max(span[1], end.get(first["job"], 0))
            cpu[event["engine"]] += cpu_seconds(event)
            rss = max(rss, event.get("rss", 0))
        if kind == "engine_exit":
            for ticket in [key for key, value in issued.items() if value["pid"] == event["pid"]]:
                first = issued.pop(ticket)
                spans.append((elapsed(first), elapsed(event), first["seat"], first["job"], first["tenant"], first["pid"],
                              first["fence"], first.get("seatLeaseFence")))
    assert not issued
    for tenant in {row["tenantId"] for row in plan.values()}:
        intervals = sorted(row for row in spans if row[4] == tenant)
        for i, x in enumerate(intervals):
            for y in intervals[i+1:]:
                if y[0] >= x[1]:
                    break
                assert x[3] == y[3] and x[2] == y[2], (tenant, "Concurrent distinct jobs or CPUs")
    for pid in {row[5] for row in spans}:
        intervals = sorted(row for row in spans if row[5] == pid)
        assert all(x[1] <= y[0] for x, y in zip(intervals, intervals[1:])), (pid, "Engine overlapped its own commands")
    return data, plan, jobs, spans, end, dict(cpu), rss


def held_intervals(commands):
    """The command batch occupies its seat until all its actual commands end.

    A descriptor queued before its first engine starts is outside the interval.
    Gaps between the two engines of a still active batch do not free a seat.
    """
    held = {}
    for start, end, seat, job, tenant, _pid, claim, lease in commands:
        key = (seat, job, tenant, claim, lease)
        first, last = held.get(key, (start, end))
        held[key] = min(first, start), max(last, end)
    return [(first, last, seat, job, tenant) for (seat, job, tenant, _, _), (first, last) in held.items()]


def cpu_seconds(event, cumulative=False):
    key = "cumulativeCpu" if cumulative else "cpu"
    value = event.get(key)
    if isinstance(value, dict):
        return sum(value.values()) / 1e6
    return int(event.get(key + "Ns", 0)) / 1e9


def costs(profile):
    events = profile["events"]
    sql = profile["sql"]
    retained = {(row["job_id"], int(row["claim_fence"]), row["cursor"] - 1, int(row["lease_fence"])) for row in profile["proofs"]}
    work = [event for event in events if event["kind"] in ("result", "fault_boundary")]
    retained_without_seat = {key[:3] for key in retained}
    def is_retained(event):
        key = (event["jobId"], event["fence"], event["cursor"])
        return (*key, event["seatLeaseFence"]) in retained if "seatLeaseFence" in event else key in retained_without_seat
    lost = [event for event in work if not is_retained(event)]
    discarded = {(event["jobId"], event["cursor"]) for event in lost}
    reran = [event for event in work if (event["jobId"], event["cursor"]) in discarded and is_retained(event)]
    ready = [event for event in events if event["kind"] == "ready"]
    by_engine = {}
    for event in ready:
        by_engine.setdefault((event["cpu"], event["engine"]), []).append(event)
    lease = [record for record in sql if "compute_resource_leases" in record["query"] or
             "resident_replay_seats" in record["query"]]
    checkpoints = [record for record in sql if "INTO resident_replay_exec_events" in record["query"]]
    calls = lambda records: sum(int(record["calls"]) for record in records)
    return {"initialBootstrapCpuSeconds": sum(cpu_seconds(entries[0], True) for entries in by_engine.values()),
            "restartBootstrapCpuSeconds": sum(cpu_seconds(event, True) for entries in by_engine.values() for event in entries[1:]),
            "gracefullyClosedEngineCpuSeconds": sum(cpu_seconds(event, True) for event in events if event["kind"] == "totals"),
            "discardedUnitCount": len(discarded), "discardedCpuSecondsLowerBound": sum(map(cpu_seconds, lost)),
            "replayedUnitCount": len({(event["jobId"], event["cursor"]) for event in reran}),
            "replayedUnitCpuSeconds": sum(map(cpu_seconds, reran)),
            "controllerSerializationCpuSeconds": sum(event.get("encodeCpuUs", 0) + event.get("decodeCpuUs", 0) for event in events) / 1e6,
            "commandBytes": sum(event.get("commandBytes", 0) for event in events),
            "replyBytes": sum(event.get("replyBytes", 0) for event in events),
            "nativeRelayBytes": sum(event.get("relayBytes", 0) for event in events),
            "governorCustodyAcquisitions": len(profile["physicalLedger"]),
            "governorAndCustodySqlCalls": calls(lease), "governorAndCustodySqlExecutionMs": sum(float(q["total_exec_time"]) for q in lease),
            "checkpointCalls": calls(checkpoints), "checkpointSqlExecutionMs": sum(float(q["total_exec_time"]) for q in checkpoints),
            "fencedUnitRecords": len(retained), "sqlCalls": calls(sql),
            "sqlExecutionMs": sum(float(record["total_exec_time"]) for record in sql),
            "deliveryOutcomes": dict(Counter(row["outcome"] for row in profile.get("attempts", []))),
            "controllerCpuSeconds": sum(profile.get("controllerCpu", {}).values()) / 1e6}


def measured_caps(profile, commands):
    peak = 0
    current = 0
    permits = profile["physicalLedger"]
    for _, change in sorted((float(row[edge]), delta) for row in permits for edge, delta in (("acquired_ms", 1), ("released_ms", -1))):
        current += change
        assert 0 <= current <= 2
        peak = max(peak, current)
    assert current == 0 and peak == 2
    for seat in {row["seat"] for row in permits}:
        intervals = sorted((float(row["acquired_ms"]), float(row["released_ms"])) for row in permits if row["seat"] == seat)
        assert all(a[1] <= b[0] for a, b in zip(intervals, intervals[1:]))
    for tenant in {row[4] for row in commands}:
        spans = sorted(row for row in held_intervals(commands) if row[4] == tenant)
        assert all(a[1] <= b[0] for a, b in zip(spans, spans[1:])), (tenant, "Held tenant cap exceeded")
    rss = {}
    seat_peak = 0
    for event in profile["events"]:
        if event["kind"] == "engine_exit":
            rss.pop(event["name"], None)
        if event.get("rss") is not None:
            rss[event["name"]] = event["cpu"], event["rss"]
            seat_peak = max(seat_peak, sum(usage for seat, usage in rss.values() if seat == event["cpu"]))
        if event["kind"] == "ready":
            assert event["pinned"] == str(event["cpu"]) and event["mapped"] <= event["virtualBytes"]
    return {"peakGovernorPermits": peak, "tenantSeatPeak": 1, "sampledSeatRssBytes": seat_peak}


def window(name, profile, plan, jobs, baseline, old_spans, samples, work, end, curve):
    reserve = [(a, b) for a, b, seat, *_ in work if seat == 2]
    horizon = max(job["deadline"] for job in plan.values())
    points = {0, horizon, *[job["arrival"] for job in plan.values()], *[job["deadline"] for job in plan.values()]}
    points.update(t for t, _ in samples if 0 <= t <= horizon)
    points.update(v for a, b, *_ in work for v in (a, b) if 0 <= v <= horizon)
    points.update(v for a, b in old_spans for v in (a, b) if 0 <= v <= horizon)
    points.update(float(row["completed_ms"]) - zero for records, zero in [(jobs, baseline["beginEpoch"]),
                 (profile["jobs"], profile["t0"])] for row in records.values() if row["completed_ms"] is not None)
    points = sorted(point for point in points if 0 <= point <= horizon)
    old_t = [s[0] for s in samples]
    stats = Counter()
    idle = []
    for a, b in zip(points, points[1:]):
        t = (a + b) / 2
        dt = b - a
        index = bisect.bisect_right(old_t, t) - 1
        old_wait = index >= 0 and t <= old_t[-1] and samples[index][1]
        occupants = [row for row in work if row[0] <= t < row[1]]
        tenants = {row[4] for row in occupants}
        new_wait = any(job["workloadClass"] == "HEAVY" and job["arrival"] <= t < job["deadline"]
                       and (job["id"] not in end or t < end[job["id"]]) and job["tenantId"] not in tenants
                       for job in plan.values())
        old_free = not any(x <= t < y for x, y in old_spans)
        new_free = not any(x <= t < y for x, y in reserve)
        if old_wait:
            stats["baselineWaitMs"] += dt
            stats["baselineIdleMs"] += dt * old_free
        if new_wait:
            stats["candidateWaitMs"] += dt
            stats["candidateIdleMs"] += dt * new_free
            if new_free:
                if idle and idle[-1][1] == a:
                    idle[-1][1] = b
                else:
                    idle.append([a, b])
        if old_wait and new_wait:
            stats["sharedWindowMs"] += dt
            stats["baselineSharedIdleMs"] += dt * old_free
            stats["candidateSharedIdleMs"] += dt * new_free
        if curve is not None:
            curve.writerow([name, a / 1000, b / 1000, int(old_wait), int(new_wait), int(not old_free), int(not new_free),
                            int(any(row[2] == 2 and plan[row[3]]["workloadClass"] == "HEAVY" for row in occupants)),
                            stats["baselineIdleMs"] / 1000, stats["candidateIdleMs"] / 1000,
                            stats["baselineSharedIdleMs"] / 1000, stats["candidateSharedIdleMs"] / 1000])
    return stats, idle


def score(prior, path, curve=None, job_ledger=None):
    profile, new_plan, new_jobs, work, end, cpu, rss = candidate(path)
    baseline, plan, jobs, old_spans, samples = raw_baseline(prior, profile["pair"])
    assert plan == new_plan and {k: v["id"] for k, v in jobs.items()} == {k: v["id"] for k, v in new_jobs.items()}
    assert all(old["chain"] == new_jobs[key]["chain"] for key, old in jobs.items()
               if old["status"] == "completed" and new_jobs[key]["status"] == "completed")
    mode = profile.get("mode", "lending" if profile.get("lending", True) else "unloaned")
    name = profile["pair"] if mode == "lending" else profile["pair"] + "-" + mode
    scoped = {**profile, "jobs": new_jobs}
    stats, idle = window(name, scoped, plan, jobs, baseline, old_spans, samples, held_intervals(work), end, curve)
    command_stats, _ = window(name, scoped, plan, jobs, baseline, old_spans, samples, work, end, None)
    completion = {}
    for cls in CLASSES:
        completion[cls] = {}
        ids = {label for label, row in plan.items() if row["workloadClass"] == cls}
        wins = {}
        for name, records, zero in (("baseline", jobs, baseline["beginEpoch"]), ("candidate", new_jobs, profile["t0"])):
            lag = sorted(float(records[k]["completed_ms"]) - zero - plan[k]["arrival"] for k in ids
                         if records[k]["completed_ms"] is not None and records[k]["status"] == "completed")
            wins[name] = {k for k in ids if records[k]["completed_ms"] is not None and records[k]["status"] == "completed"
                          and float(records[k]["completed_ms"]) - zero <= plan[k]["deadline"]}
            completion[cls][name] = {"offered": len(ids), "on_time": len(wins[name]), "completed": len(lag),
                "p95_ms": lag[math.ceil(len(lag)*.95)-1] if lag else None,
                "p99_ms": lag[math.ceil(len(lag)*.99)-1] if lag else None}
            if job_ledger is not None:
                for key in sorted(ids):
                    job = records[key]
                    completed = float(job["completed_ms"]) - zero if job["completed_ms"] is not None else None
                    job_ledger.writerow([profile["pair"], mode, name, cls, key, job["id"], plan[key]["tenantId"],
                                         plan[key]["arrival"], plan[key]["deadline"], job["status"],
                                         completed, int(key in wins[name]), job["claim_fence"], job["cursor"], job["chain"]])
        completion[cls]["lostOnTime"] = sorted(wins["baseline"] - wins["candidate"])
    def ratio(a, b):
        return stats[a] / stats[b] if stats[b] else None
    return {"pair": profile["pair"], "mode": mode, "capacity": dict(stats),
            "sharedReduction": ratio("baselineSharedIdleMs", "candidateSharedIdleMs"),
            "ownReduction": ratio("baselineIdleMs", "candidateIdleMs"),
            "commandOnlyCapacity": dict(command_stats),
            "commandOnlySharedReduction": command_stats["baselineSharedIdleMs"] / command_stats["candidateSharedIdleMs"]
            if command_stats["candidateSharedIdleMs"] else None,
            "largestCandidateIdleMs": sorted([(round(b-a, 3), round(a, 3)) for a, b in idle], reverse=True)[:15],
            "cpuSeconds": cpu, "peakWorkingSetBytes": rss, "peakConnections": profile["peakConnections"],
            "caps": measured_caps(profile, work),
            "completion": completion, "costs": costs(profile), "failures": profile["failures"]}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("prior", type=Path)
    parser.add_argument("arms", type=Path, nargs="+")
    parser.add_argument("--curves", type=Path)
    parser.add_argument("--job-ledger", type=Path)
    args = parser.parse_args()
    if not args.curves and not args.job_ledger:
        print(json.dumps([score(args.prior, p) for p in args.arms], indent=2))
        return
    from contextlib import ExitStack
    with ExitStack() as files:
        curve = csv.writer(files.enter_context(args.curves.open("w", newline=""))) if args.curves else None
        if curve:
            curve.writerow(["pair", "start_s", "end_s", "baseline_eligible_wait", "candidate_eligible_wait",
                            "baseline_reserve_occupied", "candidate_reserve_occupied", "candidate_borrow_occupied",
                            "baseline_idle_slot_s", "candidate_idle_slot_s", "baseline_shared_idle_slot_s", "candidate_shared_idle_slot_s"])
        ledger = csv.writer(files.enter_context(args.job_ledger.open("w", newline=""))) if args.job_ledger else None
        if ledger:
            ledger.writerow(["pair", "mode", "arm", "class", "job", "job_id", "tenant_id", "arrival_ms", "deadline_ms",
                             "status", "completed_ms", "on_time", "claim_fence", "cursor", "result_chain"])
        print(json.dumps([score(args.prior, path, curve, ledger) for path in args.arms], indent=2))


if __name__ == "__main__":
    main()
