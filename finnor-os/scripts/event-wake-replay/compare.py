#!/usr/bin/env python3
"""Compare two pinned signed event-wake replays and retain exact result gates."""
import argparse
import csv
import hashlib
import json
import re
import statistics
from datetime import datetime
from pathlib import Path

ACQUIRED = re.compile(r"^(\S+ \S+) UTC \[(\d+)\].*acquired (.+?) after ([\d.]+) ms")
STATEMENT = re.compile(r"^(\S+ \S+) UTC \[(\d+)\] STATEMENT:  (.+)")
COHORTS = ("ordinary", "expanded", "extended-ordinary", "extended-expanded")
FIELDS = ("label", "status", "winner", "source", "provider", "eventType", "occurredAt", "workStatus", "objectiveState",
          "revision", "expectedEventType", "cause", "claims", "jobs", "timers", "wakeJobType", "wakeCause", "wakeRevision",
          "jobBinding", "transitions")


def load(folder, name):
    return json.loads((folder / (name + ".json")).read_text())


def server_waits(folder):
    records = []
    pending = {}
    for line in (folder / "postgres.log").read_text().splitlines():
        received = ACQUIRED.search(line)
        if received:
            stamp, pid, lock, wait = received.groups()
            epoch_ms = round(datetime.fromisoformat(stamp + "+00:00").timestamp() * 1000)
            holder = {"epochMs": epoch_ms, "pid": int(pid), "lock": lock, "waitMs": float(wait)}
            pending[pid] = holder
            records.append(holder)
            continue
        statement = STATEMENT.search(line)
        if statement and statement[2] in pending:
            pending.pop(statement[2])["statement"] = statement[3]
    return records


def lock_kind(sql):
    if "pg_advisory_xact_lock" in sql and "v3-material-cut:" in sql:
        return "material-cut"
    if "pg_advisory_xact_lock" in sql and ", 904)" in sql:
        return "tenant-event"
    return "other-db-lock"


def summarize(result, log):
    ops = result["traces"]
    matches = {}
    locks = []
    for item in log:
        relevant = []
        for op in ops:
            for i, query in enumerate(op["query"]):
                if query["pid"] != item["pid"] or not query["wallStartMs"] <= item["epochMs"] <= query["wallEndMs"]:
                    continue
                if item.get("statement") and item["statement"] not in query["sql"]:
                    continue
                relevant.append((op, i, query))
        if not relevant:
            continue
        op, i, query = relevant[0]
        matches.setdefault((op["id"], i), 0)
        matches[op["id"], i] += item["waitMs"]
        locks.append({**item, "kind": lock_kind(query["sql"]), "id": op["id"], "phase": op["phase"]})

    holds = {}
    for kind in ("material-cut", "tenant-event", "other-db-lock"):
        value = [row["holdUpperMs"] for op in ops for row in op["locks"] if row["kind"] == kind]
        waits = [row["waitMs"] for row in locks if row["kind"] == kind]
        holds[kind] = {"observedWaitMs": sum(waits), "loggedWaits": len(waits),
                       "holdAckToCommitAckMs": sum(value), "medianHoldMs": statistics.median(value) if value else 0,
                       "holds": len(value)}

    # A request that never appeared in the logs can spend at most its entire
    # observed client round trip waiting at the explicit advisory acquisition.
    # All logged PostgreSQL lock classes remain in the numerator.
    unlogged_advisory_round_trip_ms = sum(
        q["endMs"] - q["startMs"]
        for op in ops for i, q in enumerate(op["query"])
        if lock_kind(q["sql"]) in ("material-cut", "tenant-event") and (op["id"], i) not in matches
    )
    by_phase = {}
    for phase in dict.fromkeys(op["phase"] for op in ops):
        phase_ops = [op for op in ops if op["phase"] == phase]
        sorted_elapsed = sorted(op["elapsedMs"] for op in phase_ops)
        by_phase[phase] = {
            "offers": len(phase_ops),
            "observedWaitMs": sum(row["waitMs"] for row in locks if row["phase"] == phase),
            "materialHoldMs": sum(row["holdUpperMs"] for op in phase_ops for row in op["locks"] if row["kind"] == "material-cut"),
            "p95Ms": sorted_elapsed[(95 * len(sorted_elapsed) + 99) // 100 - 1],
            "candidateRows": sum(
                q["rows"] for op in phase_ops for q in op["query"] if "order by" in q["sql"].lower()
                and ('from "finnor_os"."integration_events"' in q["sql"] or 'from "finnor_os"."work_event_waits"' in q["sql"])
            ),
        }
    return {"offered": result["offered"], "settledWaits": result["settledWaits"], "timedMs": result["timedMs"],
            "observedWaitMs": sum(row["waitMs"] for row in locks), "unloggedAdvisoryRoundTripMs": unlogged_advisory_round_trip_ms,
            "cpuMicros": result["cpuMicros"], "historyWriteMs": result["historyWriteMs"], "locks": holds, "phases": by_phase,
            "records": locks, "plans": result["plans"], "storage": result["storage"]}


def normalize(readback):
    return [{field: row[field] for field in FIELDS} for row in readback]


def compare_controls(past, candidate):
    fields = ("label", "winner", "workStatus", "state", "status", "cause", "claims", "transitions", "bound", "consumed", "jobStatus")
    def project(result):
        return [[row[k] for k in fields] for row in result["controls"]["outputs"]]
    assert not past["errors"] and not candidate["errors"]
    assert project(past) == project(candidate), "Control winner, transition or claim diverged"
    for result in [past, candidate]:
        restart = next(row for row in result["controls"]["checks"] if row["label"] == "actual-worker-restart")
        assert restart["resumed"]["consumed"] and restart["resumed"]["deliveries"] == restart["resumed"]["claims"] == 1
    return {"cases": len(project(past)), "exact": True, "past": past["controls"], "candidate": candidate["controls"]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("past", type=Path)
    parser.add_argument("candidate", type=Path)
    parser.add_argument("destination", type=Path)
    parser.add_argument("--require", type=float, help="Required lower-bound improvement on the predeclared extended 100× schedule")
    args = parser.parse_args()
    args.destination.mkdir(parents=True, exist_ok=True)
    canonical_log, changed_log = server_waits(args.past), server_waits(args.candidate)
    report = {}
    offered = []
    sql_times = []
    cases_bytes = Path(__file__).with_name("cases.json").read_bytes()
    cases = json.loads(cases_bytes)
    fixture_sha = hashlib.sha256(cases_bytes).hexdigest()
    pins = None
    for cohort in COHORTS:
        a, b = load(args.past, cohort), load(args.candidate, cohort)
        cohort_pins = {"past": a["revision"], "candidate": b["revision"], "caseSha256": b["caseSha256"]}
        assert a["caseSha256"] == b["caseSha256"] == fixture_sha
        assert a["revision"] == cases["pastRevision"] and a["revision"] != b["revision"], "Revisions must be pinned separately"
        assert a["node"] == b["node"], "Runtime changed across revisions"
        if pins is None:
            pins = cohort_pins
        assert pins == cohort_pins, f"{cohort}: pinned revisions changed"
        for field in ("history", "payloadBytes", "concurrency", "offered"):
            assert a[field] == b[field], f"{cohort}: input field {field} changed"
        assert a["offered"] == len(a["traces"]) == len(b["traces"]), f"{cohort}: offered case count changed"
        assert {(r["id"], r["phase"]) for r in a["traces"]} == {(r["id"], r["phase"]) for r in b["traces"]}
        assert not a["errors"] and not b["errors"], (cohort, a["errors"], b["errors"])
        assert normalize(a["readback"]) == normalize(b["readback"]), f"{cohort}: canonical result mismatch"
        assert a["settledWaits"] == b["settledWaits"] > 0
        past, candidate = summarize(a, canonical_log), summarize(b, changed_log)
        ratio = (past["observedWaitMs"] / past["settledWaits"]) / (candidate["observedWaitMs"] / candidate["settledWaits"])
        floor = past["observedWaitMs"] / (candidate["observedWaitMs"] + candidate["unloggedAdvisoryRoundTripMs"])
        report[cohort] = {"history": a["history"], "concurrency": a["concurrency"], "exact": True,
                          "ratio": ratio, "ratioWithUnloggedAdvisoryUpperBound": floor, "past": past, "candidate": candidate}
        for side, run in (("past", a), ("candidate", b)):
            for trace in run["traces"]:
                material = sum(row["holdUpperMs"] for row in trace["locks"] if row["kind"] == "material-cut")
                event = sum(row["holdUpperMs"] for row in trace["locks"] if row["kind"] == "tenant-event")
                owner = past if side == "past" else candidate
                durations = [row["waitMs"] for row in owner["records"] if row["id"] == trace["id"]]
                offered.append([cohort, side, trace["id"], trace["phase"], trace.get("error"), trace["elapsedMs"],
                                sum(durations), material, event, json.dumps(trace.get("result"))])
                for q in trace["query"]:
                    sql_times.append([cohort, side, trace["id"], trace["phase"], q["pid"], q["wallStartMs"], q["wallEndMs"],
                                      q["endMs"] - q["startMs"], q["rows"], q.get("failure"), q["sql"]])
    for start, expanded in (("ordinary", "expanded"), ("extended-ordinary", "extended-expanded")):
        assert report[expanded]["history"] == 100 * report[start]["history"]
    past_controls, candidate_controls = load(args.past, "controls"), load(args.candidate, "controls")
    assert pins is not None and past_controls["revision"] == pins["past"] and candidate_controls["revision"] == pins["candidate"]
    assert past_controls["caseSha256"] == candidate_controls["caseSha256"] == fixture_sha
    output = {"pins": pins, "cohorts": report, "controls": compare_controls(past_controls, candidate_controls)}
    (args.destination / "matched.json").write_text(json.dumps(output, indent=2) + "\n")
    for name, labels, rows in [
        ("offered-lock-traces.csv", ("cohort", "revision", "id", "phase", "error", "elapsed_ms", "logged_db_wait_ms",
                                    "material_hold_ms", "event_hold_ms", "handler_result"), offered),
        ("sql-traces.csv", ("cohort", "revision", "id", "phase", "pid", "dispatch_epoch_ms", "end_epoch_ms",
                           "query_ms", "returned_rows", "error", "sql"), sql_times),
    ]:
        with (args.destination / name).open("w", newline="") as file:
            writer = csv.writer(file)
            writer.writerow(labels)
            writer.writerows(rows)
    for name, row in report.items():
        print(f"{name}: {row['ratio']:.2f}× measured lock-wait improvement, {row['ratioWithUnloggedAdvisoryUpperBound']:.2f}× with advisory uncertainty")
    if args.require is not None:
        assert report["extended-expanded"]["ratioWithUnloggedAdvisoryUpperBound"] >= args.require, "Expanded lock-wait gate failed"


if __name__ == "__main__":
    main()
