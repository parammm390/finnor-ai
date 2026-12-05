#!/usr/bin/env python3
"""Reconcile two frozen real-handler replays and plot their measured curves.

Uses only the recorded outcome ledger for success counts. SQL timings remain
client round-trip measurements; sampled locks and shared CPU are not relabeled
as exact lock duration or exclusive handler CPU.
"""
import argparse
import collections
import csv
import gzip
import hashlib
import json
import math
from pathlib import Path
from k01_k11_reconcile import grade, GRADING_VERSION


OUTCOMES = ("correct_on_time", "late", "incorrect", "expired", "rejected", "unfinished")
CLASSES = ("signed_thread_read", "signed_action_reject", "scheduled_learning_digest", "capability_duckdb")


def read_json(path):
    return json.loads(path.read_text())


def events(directory, filename):
    path = directory / filename
    if not path.exists():
        path = directory / (filename + ".gz")
    if not path.exists():
        return
    opener = gzip.open if path.suffix == ".gz" else open
    with opener(path, "rt") as stream:
        for line in stream:
            if line.strip():
                yield json.loads(line)


def percentile(values, p):
    values = sorted(x for x in values if isinstance(x, (int, float)) and math.isfinite(x))
    return values[max(0, math.ceil(len(values) * p) - 1)] if values else None


def distribution(values):
    values = [x for x in values if isinstance(x, (int, float)) and math.isfinite(x)]
    return {"count": len(values), "mean": sum(values) / len(values) if values else None,
            "p50": percentile(values, .5), "p95": percentile(values, .95),
            "p99": percentile(values, .99), "max": max(values) if values else None}


def rows_summary(rows, start, duration):
    end = start + duration
    successful = [r for r in rows if r["outcome"] == "correct_on_time"]
    in_window = [r for r in successful if r["verifiedAtMs"] <= end]
    observed = [r for r in rows if r["outcome"] in ("correct_on_time", "late")]
    counts = {key: sum(r["outcome"] == key for r in rows) for key in OUTCOMES}
    return {
        "offered": len(rows), "outcomes": counts,
        "correctOnTimeCohortPerMinute": len(successful) * 60000 / duration,
        "correctOnTimeWithinArrivalWindowPerMinute": len(in_window) * 60000 / duration,
        "correctOnTimeVerifiedDuringDrain": len(successful) - len(in_window),
        "successFraction": len(successful) / len(rows) if rows else None,
        "notVerifiedOnTime": len(rows) - len(successful),
        "verifiedLatencyMs": distribution([r["latencyMs"] for r in observed]),
        "queueAgeMs": distribution([r["queueAgeMs"] for r in rows]),
        "timeToClaimMs": distribution([r["timeToClaimMs"] for r in rows]),
        "driverLagMs": distribution([r["driverLagMs"] for r in rows]),
        "httpStatusCounts": dict(collections.Counter(str(r["statusCode"]) for r in rows if r["statusCode"] is not None)),
    }


def load_run(directory):
    complete = read_json(directory / "COMPLETE.json")
    assert complete["completed"], "run is incomplete"
    manifest = read_json(directory / "manifest.json")
    schedule = read_json(directory / "schedule.json")
    curve = read_json(directory / "saturation-curve.json")
    resource = read_json(directory / "resource-envelope.json")
    raw_ledger = list(events(directory, "outcome-ledger.jsonl"))
    ledger = [grade(row) for row in raw_ledger]
    offered = {r["offerId"]: r for r in schedule["offers"]}
    assert len(ledger) == len(offered) == len({r["offerId"] for r in ledger}), "offer reconciliation mismatch"
    assert {r["offerId"] for r in ledger} == set(offered), "missing or extra offers"
    for row in ledger:
        assert row["outcome"] in OUTCOMES
        for key, value in offered[row["offerId"]].items():
            assert row[key] == value, f"schedule changed: {key}"
        if row["outcome"] in ("correct_on_time", "late"):
            assert row["verifiedAtMs"] is not None and row["latencyMs"] == row["verifiedAtMs"] - row["offeredAtMs"]
            assert (row["verifiedAtMs"] <= row["deadlineAtMs"]) == (row["outcome"] == "correct_on_time")
    starts = {e["pointId"]: e for e in events(directory, "point-events.jsonl") if e["event"] == "start"}
    recorded = {p["pointId"]: p for p in curve["points"]}
    points = []
    for point in manifest["points"]:
        rows = [r for r in ledger if r["pointId"] == point["id"]]
        start = starts[point["id"]]["atMs"]
        result = {"pointId": point["id"], "offersPerSecond": point["offersPerSecond"],
                  "pointStartMs": start, "arrivalDurationMs": point["durationMs"],
                  "actualRateLimitPhaseMs": starts[point["id"]]["actualRateLimitPhaseMs"],
                  "drainMs": recorded[point["id"]]["drainMs"],
                  **{key: recorded[point["id"]][key] for key in (
                      "elapsedThroughCensorMs", "goodputPerElapsedMinute", "arrivalWindowUnfinishedCount",
                      "activeJobsAtCensor", "pendingHttpAtCensor", "initialBacklog", "finalBacklog")},
                  **rows_summary(rows, start, point["durationMs"]),
                  "interactive": rows_summary([r for r in rows if r["workClass"] in CLASSES[:2]], start, point["durationMs"]),
                  "byClass": {c: rows_summary([r for r in rows if r["workClass"] == c], start, point["durationMs"]) for c in CLASSES},
                  "byTenant": {t: rows_summary([r for r in rows if r["tenantLabel"] == t], start, point["durationMs"]) for t in ("heavy", "small", "scheduled-obligation")},
                  "byTenantAndClass": {t: {c: rows_summary([r for r in rows if r["tenantLabel"] == t and r["workClass"] == c], start, point["durationMs"]) for c in CLASSES} for t in ("heavy", "small", "scheduled-obligation")},
                  "fairness": recorded[point["id"]]["fairness"]}
        raw_counts = {key: sum(r["outcome"] == key for r in raw_ledger if r["pointId"] == point["id"]) for key in OUTCOMES}
        assert raw_counts == recorded[point["id"]]["outcomes"], "raw curve/ledger disagreement"
        result["rawOutcomeCounts"] = raw_counts
        assert all(sum(r["workClass"] == c for r in rows) == len(rows) * manifest["mix"][c] for c in CLASSES)
        points.append(result)
    durations = collections.defaultdict(list)
    lock_samples = collections.Counter()
    connection_samples = collections.defaultdict(set)
    process_rss = collections.defaultdict(list)
    for event in events(directory, "spans.jsonl"):
        at = event.get("utcMs", -1)
        point = next((p for p in points if p["pointStartMs"] <= at <= p["pointStartMs"] + p["arrivalDurationMs"]), None)
        if point is None:
            continue  # Seeding, migrations, warm-up and drain are not timed capacity.
        fields = event.get("fields", {})
        key = point["pointId"]
        process = event.get("processLabel", "unknown")
        if event["kind"] in ("pg.query", "pg.pool.acquire", "pg.transaction", "handler.end"):
            category = fields.get("category", event["kind"])
            durations[(key, process, category)].append(fields.get("durationMs"))
        if event["kind"] == "pg.wait_sample":
            connection_samples[(key, event.get("context", {}).get("traceId"))].add(fields.get("backendPid"))
            if fields.get("waitEventType") == "Lock":
                lock_samples[key] += 1
        if event["kind"] == "process.resource_interval":
            process_rss[(key, process)].append(fields.get("rssBytes", fields.get("rss")))
    ages = collections.defaultdict(list)
    for event in events(directory, "queue-age.jsonl"):
        ages[event["pointId"]].append(event)
    for point in points:
        key = point["pointId"]
        point["clientSpanDurationMs"] = {f"{process}:{category}": distribution(values)
                                       for (p, process, category), values in durations.items() if p == key}
        point["clientSpanSampling"] = "Completion timestamp inside arrival window; operations completing during drain are excluded. SQL elapsed is not exclusive CPU or exact lock duration."
        point["observedLockWaitSamples"] = lock_samples[key]
        point["maximumSampledDatabaseBackendsIncludingObserver"] = max(
            (len(pids) + 1 for (p, _trace), pids in connection_samples.items() if p == key), default=None)
        point["sampledNodeRssBytes"] = {process: distribution(values) for (p, process), values in process_rss.items() if p == key}
        samples = [a for a in ages[key] if 0 <= a["elapsedMs"] <= point["arrivalDurationMs"]]
        point["backlogAtLastArrivalSample"] = samples[-1] if samples else None
        point["backlogAtFirstArrivalSample"] = samples[0] if samples else None
    reclassified = [r["offerId"] for r in ledger if r["outcome"] != r["rawOutcome"]]
    grading_receipt = {"version": GRADING_VERSION,
                       "graderSha256": hashlib.sha256(Path(__file__).with_name("k01_k11_reconcile.py").read_bytes()).hexdigest(),
                       "rawLedgerSha256": hashlib.sha256((directory / "outcome-ledger.jsonl").read_bytes()).hexdigest(),
                       "rawCurveSha256": hashlib.sha256((directory / "saturation-curve.json").read_bytes()).hexdigest(),
                       "reclassifiedOffers": reclassified, "successesAdded": 0,
                       "timingFieldsChanged": False, "rawArtifactsModified": False}
    return {"label": complete["label"], "ledgerRows": len(ledger), "reconciled": True, "gradingReceipt": grading_receipt,
            "scheduleSha256": complete["scheduleSha256"], "resourceEnvelope": resource,
            "qualificationGaps": manifest["qualificationGaps"], "points": points}, ledger


def n(value, decimals=1):
    return "—" if value is None else f"{value:,.{decimals}f}"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("baseline", type=Path)
    parser.add_argument("candidate", type=Path)
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args()
    baseline, base_rows = load_run(args.baseline)
    candidate, candidate_rows = load_run(args.candidate)
    assert baseline["scheduleSha256"] == candidate["scheduleSha256"], "different offered schedules"
    b, c = baseline["resourceEnvelope"], candidate["resourceEnvelope"]
    for key in ("manifestSha256", "nodeVersion", "nodeOldSpaceMiB", "pgSettings", "actualApplicationPoolMax", "fixedPoolTopology",
                "inheritedCpuAffinity", "availableParallelism", "fixedApiLimits", "python", "computeGovernor", "model"):
        assert b[key] == c[key], f"resource envelope changed: {key}"
    assert b["sourceHashes"]["harnessFiles"] == c["sourceHashes"]["harnessFiles"], "different replay harness"
    args.out.mkdir(parents=True, exist_ok=True)
    analysis = {"schema": "finnor.k01-k11.comparison.v1", "qualifiedFor100xClaim": False,
                "sameSchedule": True, "sameRecordedLocalEnvelope": True,
                "baseline": baseline, "candidate": candidate}
    (args.out / "comparison.json").write_text(json.dumps(analysis, indent=2) + "\n")
    for label, rows in (("baseline", base_rows), ("candidate", candidate_rows)):
        with (args.out / f"{label}-reconciled-outcome-ledger.jsonl").open("w") as output:
            for row in rows:
                output.write(json.dumps(row, separators=(",", ":")) + "\n")
    fields = ["variant", "pointId", "offerId", "workClass", "tenantLabel", "tenantId", "offsetMs", "offeredAtMs", "deadlineAtMs", "dispatchAtMs", "driverLagMs", "acceptedAtMs", "claimedAtMs", "handlerStartedAtMs", "handlerEndedAtMs", "verifiedAtMs", "terminalAtMs", "outcome", "rawOutcome", "statusCode", "latencyMs", "queueAgeMs", "timeToClaimMs", "jobId", "runId", "oracle", "failure", "gradingReason"]
    with (args.out / "outcome-ledger.csv").open("w", newline="") as output:
        writer = csv.DictWriter(output, fields, extrasaction="ignore", lineterminator="\n")
        writer.writeheader()
        for label, rows in (("baseline", base_rows), ("candidate", candidate_rows)):
            writer.writerows({"variant": label, **row} for row in rows)
    lines = ["# Measured local replay comparison", "", "These are controlled local observations. The original production p95, physical resource envelope, scheduled digest deadline and external provider quota are unavailable; the 100× target is not qualified.", "",
             "`Cohort/min` includes correct on-time results verified during drain and divides by the fixed arrival interval. `Window/min` counts only results verified during that interval. Growing backlog or a large drain prevents interpreting cohort goodput as sustainable capacity.", "",
             "The same frozen reconciliation rule classifies timed-out actions observed still pending with no rejection audit as unfinished. Original raw ledgers remain unchanged; no success or timing is added. Counts below use the reconciled ledgers.", "",
             "| Offered/s | Baseline cohort/min | Candidate cohort/min | Ratio | Baseline window/min | Candidate window/min | Baseline / candidate 429s |", "|---:|---:|---:|---:|---:|---:|---:|"]
    for bp, cp in zip(baseline["points"], candidate["points"]):
        ratio = cp["correctOnTimeCohortPerMinute"] / bp["correctOnTimeCohortPerMinute"] if bp["correctOnTimeCohortPerMinute"] else None
        lines.append(f'| {bp["offersPerSecond"]} | {n(bp["correctOnTimeCohortPerMinute"])} | {n(cp["correctOnTimeCohortPerMinute"])} | {n(ratio, 3)}× | {n(bp["correctOnTimeWithinArrivalWindowPerMinute"])} | {n(cp["correctOnTimeWithinArrivalWindowPerMinute"])} | {bp["httpStatusCounts"].get("429", 0)} / {cp["httpStatusCounts"].get("429", 0)} |')
    for label, run in (("Baseline", baseline), ("Candidate", candidate)):
        lines += ["", f"## {label}: exhaustive outcomes and tails", "", "| Offered/s | On time | Late | Incorrect | Expired | Rejected | Unfinished | Verified p95 ms | Claim p95 ms | Driver lag p95 ms |", "|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|"]
        for point in run["points"]:
            counts = " | ".join(str(point["outcomes"][key]) for key in OUTCOMES)
            lines.append(f'| {point["offersPerSecond"]} | {counts} | {n(point["verifiedLatencyMs"]["p95"])} | {n(point["timeToClaimMs"]["p95"])} | {n(point["driverLagMs"]["p95"])} |')
        lines += ["", "Latency quantiles describe verified results; rejected, expired and unverified offers remain in the outcome columns and denominator."]
    (args.out / "MEASURED.md").write_text("\n".join(lines) + "\n")
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    fig, axes = plt.subplots(2, 2, figsize=(13, 9), layout="constrained")
    for run, color in ((baseline, "#556577"), (candidate, "#007f77")):
        points = run["points"]
        x = [p["offersPerSecond"] for p in points]
        axes[0, 0].plot(x, [p["correctOnTimeCohortPerMinute"] for p in points], "o-", color=color, label=run["label"] + " cohort")
        axes[0, 0].plot(x, [p["correctOnTimeWithinArrivalWindowPerMinute"] for p in points], "o--", color=color, alpha=.7, label=run["label"] + " arrival window")
        axes[0, 1].plot(x, [100 * p["successFraction"] for p in points], "o-", color=color, label=run["label"])
        axes[1, 0].plot(x, [p["verifiedLatencyMs"]["p95"] for p in points], "o-", color=color, label=run["label"])
        axes[1, 1].plot(x, [p["timeToClaimMs"]["p95"] for p in points], "o-", color=color, label=run["label"])
    for axis, title, ylabel in zip(axes.flat,
            ("Verified correct, on-time goodput", "All-offer on-time success fraction", "Verified-result latency p95", "Offered-to-claim p95"),
            ("Correct on time / minute", "Percent of all offers", "Milliseconds", "Milliseconds")):
        axis.set_xscale("log", base=2)
        axis.set_xlabel("Offered items / second (open loop)")
        axis.set_ylabel(ylabel)
        axis.set_title(title)
        axis.grid(alpha=.2)
        axis.legend(fontsize=8)
    axes[0, 1].set_ylim(0, 105)
    fig.suptitle("FINNOR / Centropy · controlled real-handler replay\nSame schedule and recorded local limits; original production SLO and provider capacity unqualified", fontsize=13)
    fig.savefig(args.out / "saturation-curves.png", dpi=170)
    svg = args.out / "saturation-curves.svg"
    fig.savefig(svg)
    svg.write_text("\n".join(line.rstrip() for line in svg.read_text().splitlines()) + "\n")
    print(json.dumps({"reconciled": True, "baselineOffers": len(base_rows), "candidateOffers": len(candidate_rows), "qualifiedFor100xClaim": False}))


if __name__ == "__main__":
    main()
