#!/usr/bin/env python3
"""Render the delivered report from reconciled, immutable replay observations."""
import argparse
import json
from pathlib import Path


def read(path):
    return json.loads(path.read_text())


def number(value, places=1):
    return "—" if value is None else f"{value:,.{places}f}"


def table(headers, rows):
    return ["| " + " | ".join(headers) + " |", "| " + " | ".join("---" for _ in headers) + " |"] + [
        "| " + " | ".join(str(cell) for cell in row) + " |" for row in rows
    ]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("evidence", type=Path)
    args = parser.parse_args()
    first = read(args.evidence / "iteration-1-comparison/comparison.json")
    final = read(args.evidence / "comparison/comparison.json")
    baseline, iteration, candidate = final["baseline"], first["candidate"], final["candidate"]
    assert first["baseline"]["scheduleSha256"] == baseline["scheduleSha256"] == candidate["scheduleSha256"]
    bp, ip, cp = baseline["points"], iteration["points"], candidate["points"]
    high_b, high_c = bp[-1], cp[-1]
    gain = high_c["correctOnTimeCohortPerMinute"] / high_b["correctOnTimeCohortPerMinute"]
    window_gain = high_c["correctOnTimeWithinArrivalWindowPerMinute"] / high_b["correctOnTimeWithinArrivalWindowPerMinute"]
    lines = [
        "# K01–K11: measured queue and transaction changes", "",
        "## Result and decision", "",
        f"At the highest repeated load, {high_c['offersPerSecond']:g} offers/second, the final candidate verified **{high_c['outcomes']['correct_on_time']:,} correct on-time results per arrival minute**, compared with **{high_b['outcomes']['correct_on_time']:,}** at baseline: **{gain:.3f}×**. Results verified inside that minute increased from **{high_b['correctOnTimeWithinArrivalWindowPerMinute']:,.0f} to {high_c['correctOnTimeWithinArrivalWindowPerMinute']:,.0f}**, or **{window_gain:.3f}×**.", "",
        "**The requested 100× result under the original production contract is not established.** The implementation and three complete local curves are delivered. Original numerical interactive p95 and tenant-service budgets, the digest business deadline, production resource allocation and external provider quota were unavailable. Aggregate physical memory was not capped, and this native workload does not exercise model/provider or shared-governor capacity.", "",
        "The repository is parammm390/finnor-ai; its README identifies Centropy as FINNOR's Private Equity infrastructure. K01–K11 names this workstream. No authoritative definition of eleven original K cases was recovered.", "",
        "## Provenance and what changed", "",
    ]
    lines += table(["Revision", "Measured commit", "Change"], [
        ["Baseline", baseline["resourceEnvelope"]["repositoryHead"], "Original queue and transaction owner"],
        ["Iteration 1", iteration["resourceEnvelope"]["repositoryHead"], "Eligible-tenant shortlist, generation-aware idle-cache invalidation, transaction-local ORM promotion, grouped transaction setup"],
        ["Final candidate", candidate["resourceEnvelope"]["repositoryHead"], "One narrow ordered candidate scan, locking the same winning tenant before full-row retrieval"],
    ])
    lines += ["", "All three revisions replayed the same 10,230 scheduled offers with identical executed harness hashes and recorded local limits. That is 30,690 offer observations across three source revisions, not three independent replications of one revision. The manifest hash is " + candidate["resourceEnvelope"]["manifestSha256"] + ". The schedule hash is " + candidate["scheduleSha256"] + ".", "",
              "The detailed change rationale and test mapping are in [IMPLEMENTATION.md](IMPLEMENTATION.md). The [final source audit](final-source-audit.json) additionally binds packages/db/index.ts, which the original frozen harness did not hash. Any subsequent type-only harness cleanup is separately recorded; the raw executed-source hashes are retained.", "",
              "## Saturation curves", "",
              "Cohort/min divides on-time results from the offered cohort by its original 60-second arrival duration, including eligible verification during drain. Window/min counts only on-time results verified inside that arrival minute. Neither finite statistic alone proves sustainable capacity.", ""]
    lines += table(["Offered/s", "Baseline cohort/min", "Iteration 1 cohort/min", "Final cohort/min", "Final/baseline", "Baseline window/min", "Final window/min"], [
        [b["offersPerSecond"], number(b["correctOnTimeCohortPerMinute"], 0), number(i["correctOnTimeCohortPerMinute"], 0), number(c["correctOnTimeCohortPerMinute"], 0), f"{c['correctOnTimeCohortPerMinute']/b['correctOnTimeCohortPerMinute']:.3f}×", number(b["correctOnTimeWithinArrivalWindowPerMinute"], 0), number(c["correctOnTimeWithinArrivalWindowPerMinute"], 0)]
        for b, i, c in zip(bp, ip, cp)
    ])
    lines += ["", "![Measured baseline and final curves](comparison/saturation-curves.png)", "",
              "### Drain and remaining work", ""]
    lines += table(["Offered/s", "Revision", "Elapsed through censor, s", "Drain, s", "On-time/elapsed minute", "Active jobs at censor"], [
        [p["offersPerSecond"], label, number(p["elapsedThroughCensorMs"]/1000, 3), number(p["drainMs"]/1000, 3), number(p["goodputPerElapsedMinute"]), p["activeJobsAtCensor"]]
        for label, points in (("Baseline", bp), ("Final", cp)) for p in points
    ])
    lines += ["", "The comparison JSON also retains the first/final 15-second backlog summaries, arrival-window unresolved counts, pending client promises, queue-age samples and actual quota phases. A clean boundary checks tracked clients and canonical jobs; it does not independently prove cancellation of every disconnected API invocation.", "",
              "## Every offer reconciled", "",
              "Only independent expected-result verification before the original offered scoring deadline counts as correct on time. A successful admission or worker log is insufficient. Correct results verified later are late; other categories remain explicit.", ""]
    outcomes = ("correct_on_time", "late", "incorrect", "expired", "rejected", "unfinished")
    lines += table(["Offered/s", "Revision", "On time", "Late", "Incorrect", "Expired", "Rejected", "Unfinished"], [
        [p["offersPerSecond"], label] + [p["outcomes"][key] for key in outcomes]
        for label, points in (("Baseline", bp), ("Final", cp)) for p in points
    ])
    lines += ["", "The raw baseline classifier labeled 14 timed-out action requests incorrect after independent readback still showed pending actions with no rejection audit. A narrow rule frozen before the first candidate reclassifies those as unfinished. The same rule applies to every revision; it adds no success and changes no timing field. Raw ledgers and curves remain unchanged, and the comparison records every reclassified offer. Unfinished means no verified terminal result at the recorded observation boundary; it does not infer cancellation or eventual completion.", "",
              "## Tails and tenant service at every load", "",
              "Latency is conditional on a verified correct result, including late results. Rejected, expired and unresolved offers remain in the outcome denominator rather than receiving invented latency values. These read/action tails are separate from the mixed-class plot and are not certification of an unavailable original p95 budget.", ""]
    lines += table(["Offered/s", "Read p95 baseline/final, ms", "Action p95 baseline/final, ms", "Interactive p99 baseline/final, ms", "Claim p95 baseline/final, ms", "Driver lag p95 baseline/final, ms"], [
        [b["offersPerSecond"],
         f"{number(b['byClass']['signed_thread_read']['verifiedLatencyMs']['p95'])} / {number(c['byClass']['signed_thread_read']['verifiedLatencyMs']['p95'])}",
         f"{number(b['byClass']['signed_action_reject']['verifiedLatencyMs']['p95'])} / {number(c['byClass']['signed_action_reject']['verifiedLatencyMs']['p95'])}",
         f"{number(b['interactive']['verifiedLatencyMs']['p99'])} / {number(c['interactive']['verifiedLatencyMs']['p99'])}",
         f"{number(b['timeToClaimMs']['p95'])} / {number(c['timeToClaimMs']['p95'])}",
         f"{number(b['driverLagMs']['p95'])} / {number(c['driverLagMs']['p95'])}"] for b, c in zip(bp, cp)
    ])
    lines += ["", "The initial heavy/small capability pair tests actual waiting overlap and service. It arrives before the later overload, so that pair alone cannot establish sustained tenant fairness. Full tenant counts and tails are shown below; class-by-tenant p50/p95/p99/max and every failure category are retained in the comparison.", ""]
    lines += table(["Offered/s", "Revision", "Heavy on time/offered", "Small on time/offered", "Small verified p95, ms", "Small waits while heavy active", "Initial small capability on time"], [
        [p["offersPerSecond"], label, f"{p['byTenant']['heavy']['outcomes']['correct_on_time']}/{p['byTenant']['heavy']['offered']}", f"{p['byTenant']['small']['outcomes']['correct_on_time']}/{p['byTenant']['small']['offered']}", number(p["byTenant"]["small"]["verifiedLatencyMs"]["p95"]), p["fairness"]["smallWaitingWhileHeavyActive"], p["fairness"]["smallCapabilityServed"]]
        for label, points in (("Baseline", bp), ("Final", cp)) for p in points
    ])
    lines += ["", "BACKGROUND digests each represent one original obligation for a distinct tenant. This avoids counting idempotent same-tenant/day repeats as new completions, but does not reproduce a heavy BACKGROUND tenant competing with a small BACKGROUND tenant.", "",
              "### Class service and tails at every point", ""]
    class_labels = {"signed_thread_read": "Signed read", "signed_action_reject": "Signed action", "scheduled_learning_digest": "Learning digest", "capability_duckdb": "Native capability"}
    lines += table(["Offered/s", "Class", "Baseline on time/offered", "Final on time/offered", "Baseline verified p95, ms", "Final verified p95, ms", "Final verified p99, ms"], [
        [b["offersPerSecond"], class_labels[name], f"{b['byClass'][name]['outcomes']['correct_on_time']}/{b['byClass'][name]['offered']}", f"{c['byClass'][name]['outcomes']['correct_on_time']}/{c['byClass'][name]['offered']}", number(b["byClass"][name]["verifiedLatencyMs"]["p95"]), number(c["byClass"][name]["verifiedLatencyMs"]["p95"]), number(c["byClass"][name]["verifiedLatencyMs"]["p99"])]
        for b, c in zip(bp, cp) for name in c["byClass"]
    ])
    class_counts = {name: (high_b["byClass"][name]["outcomes"]["correct_on_time"], high_c["byClass"][name]["outcomes"]["correct_on_time"]) for name in high_c["byClass"]}
    claim_span = ip[-1]["clientSpanDurationMs"]["background:queue.claim.select"]
    claim_seconds = claim_span["count"] * claim_span["mean"] / 1000
    lines += ["", f"The class-specific on-time counts at the highest point are: digests {class_counts['scheduled_learning_digest'][0]:,} to {class_counts['scheduled_learning_digest'][1]:,}; reads {class_counts['signed_thread_read'][0]:,} to {class_counts['signed_thread_read'][1]:,}; signed actions {class_counts['signed_action_reject'][0]:,} to {class_counts['signed_action_reject'][1]:,}; capabilities {class_counts['capability_duckdb'][0]:,} to {class_counts['capability_duckdb'][1]:,}. The gain is concentrated in digests, not a uniform class-by-class increase. Unchanged fixed-window policies can admit different cohorts when processing crosses window boundaries; output mix and refusal counts must remain visible.", "",
              "Low-load class tails also do not uniformly improve. The table retains every point, including native-capability p95 increasing at 8 offers/second. These are single-run observations, with small samples at low load and the original two-second idle poll.", "",
              "## Contention removed at its owner", "",
              "The first binding constraint was the retained API admission policy: both baseline and iteration 1 first refused work at 8 offers/second. That policy was not relaxed. At greater load, database round trips, ORM construction during scoped work, pool waits and the serial claim-selection path added avoidable delay.", "",
              f"Iteration 1 removed repeated relational-schema construction for explicit operations and grouped parameter-free transaction setup while retaining separate tenant verification. It also invalidated stale local empty-queue observations and shortlisted eligible tenants. Its complete curve still showed {claim_seconds:.1f} seconds of BACKGROUND claim-select work completing inside the highest 60-second arrival window, motivating the second owner change.", "",
              "The final query selects each tenant's same ordered job using narrow scheduling columns, locks the winner using the unchanged outer fairness and inflight rules, then fetches the full job in the same SQL statement. Downstream guarded claim writes and delivery fences remain unchanged. Required material-state and event-wake locks remain in place. The compute governor remains unchanged: its ordered policy locks and subsequent fresh count statement protect against over-admission.", "",
              "The following span distributions include operations whose completion event falls inside the arrival window. They exclude operations completing during drain; SQL elapsed is not exclusive CPU or exact lock-held time.", ""]
    span_names = ("api-harness:pg.pool.acquire", "api-harness:pg.transaction", "background:queue.claim.select", "background:handler.end", "heavy:handler.end")
    lines += table(["Offered/s", "Span", "Baseline p95, ms", "Iteration 1 p95, ms", "Final p95, ms"], [
        [b["offersPerSecond"], name] + [number(p["clientSpanDurationMs"].get(name, {}).get("p95")) for p in (b, i, c)]
        for b, i, c in zip(bp[-2:], ip[-2:], cp[-2:]) for name in span_names
    ])
    lines += ["", "## Exact controlled local envelope", ""]
    lines += table(["Resource", "All measured revisions"], [
        ["Runtime", "Node 22.22.3; Python 3.12.16; DuckDB 1.4.5"],
        ["Workers", "2 processes: BACKGROUND concurrency 2; HEAVY concurrency 1"],
        ["API/load driver/verifier", "1 process; observer uses one dedicated PostgreSQL client"],
        ["CPU", "Inherited affinity to CPUs 0 and 1; no exclusive CPU reservation or recovered production CPU quota"],
        ["Node memory setting", "512 MiB V8 old space per Node process"],
        ["Aggregate physical memory", "No enforced aggregate cap available; unchanged old-space settings are not a physical-memory guarantee"],
        ["PostgreSQL", "18.4; max_connections=40; identical migration sequence"],
        ["PostgreSQL memory", "shared_buffers=128 MiB; work_mem=4 MiB; maintenance_work_mem=64 MiB"],
        ["PostgreSQL parallelism", "8 worker processes; 8 parallel workers; 2 workers per gather, sharing the same affinity"],
        ["Pool settings", "Observed max 10 per pool; distinct pool-instance count unverified; PostgreSQL global cap enforced"],
        ["Native capability", "DuckDB one engine thread; 128MB engine memory limit"],
        ["Polling/observation", "Original 2,000 ms idle poll; 100 ms requested outcome-observer interval"],
        ["API quotas", "120/minute per fixed IP and tenant; capability additionally 20/minute per tenant"],
        ["Model/provider/governor", "Unexercised in this native mix; external provider quota unknown"],
    ])
    lines += ["", "Full receipts include PostgreSQL settings, runtime and source hashes, actual worker readiness, observed pool configuration and CPU affinity. The 4 GiB effective-cache setting is a planner estimate. Process-family RSS can double-count shared pages and miss short-lived descendants; process CPU intervals are available, while overlapping handler CPU windows are not exclusive CPU measurements. PostgreSQL wait/blocker samples are instantaneous observations, not exact lock-duration traces. See [RESOURCE_OBSERVATIONS.json](RESOURCE_OBSERVATIONS.json) for independently aggregated CPU coverage and sampled resource observations across all three revisions.", "",
              "## Workload and deadlines", "",
              "No comparable measured arrival trace was recovered. The authorized fallback is fixed at every point: 40% signed private-thread reads, 30% signed rejection of distinct pending actions, 20% real scheduled learning digests, and 10% supported native DuckDB capability runs. All points last 60 seconds at 0.5, 2, 8, 32 and 128 offers/second. No business handler or expected outcome is mocked.", "",
              "Independent checks require exact thread content; the expected action status, actor, reason, one audit and no business effect; the exact digest finding from five failed and five completed source actions; and exact DuckDB rows/columns, source bytes, tenant/principal, engine version, query/result digests and completed job. Signed explicit rejection does not qualify planner-backed action creation or a model request.", "",
              "The planned clock is open loop, with driver lag retained. Client/scoring ceilings are 20 seconds for reads and 60 seconds for actions and capabilities, anchored to scheduled offer time. The capability's later admission-anchored owner deadline cannot extend scoring. Digest scoring uses an explicitly proposed local 60-second deadline. Proxy timeouts are not an original interactive p95 SLO.", "",
              "The signed fixture verifies HMAC tokens with bypass disabled and uses real restricted roles and handler owners. It does not include production Supabase/Next.js transport and does not propagate client abort into the owner request. Actual quota phases are recorded; requests delayed into another fixed window may have different admission-window membership despite identical configured limits. Runtime-log audits found no emitted fallback messages in the audited runs; that is not an independent counter dump.", "",
              "The frozen heavy tenant receives about 90% of signed offers. Sustaining the entire mix therefore requires about 0.72T heavy signed admissions for T items/minute. The retained 120/minute policy gives a conditional full-mix steady-state bound near 166.7 items/minute. This is not a bound on finite cohorts across resets, or on aggregate goodput when signed requests are refused while digests continue. See [MEASUREMENT_LIMITS.md](MEASUREMENT_LIMITS.md) for the full assumptions and qualifications.", "",
              "## Validation and reproduction", "",
              "The final measured production revision passed 44/44 focused tests with no skips, the backend TypeScript check, the existing 100,001-job indexed-plan/four-class-progress check, and the machine-local-path guard. The regression cases cover queue cache races, scoped selection, tenant fairness, concurrent claims, restricted-role RLS, same-transaction ORM promotion, rollback/context cleanup, deadline enforcement and atomic multi-policy governor capacity. These are recorded in [verification/gates.json](verification/gates.json).", "",
              "The standalone benchmark TypeScript check also passed after the documented type-only annotation; emitted JavaScript is identical to the measured harness. The large-backlog gate uses trivial handlers and only four claims; it is diagnostic evidence, not a throughput curve. Its functional database connection cap is 240 and is separate from the measured replay's 40. The complete 75-case certification and live AWS qualification were not run. Each measured revision has one sequential curve; no run-to-run variance or statistical significance is established.", "",
              "Use the [replay README](../../../../finnor-os/scripts/benchmarks/k01-k11/README.md) with the pinned runtimes and manifest. Replay each source checkout separately with CPUs 0 and 1, Node old space 512 MiB and the same Python environment. Exit zero without COMPLETE.json is not success. Analyze with analyze-k01-k11.py and render this report with render-k01-k11-report.py. The [experiment protocol](EXPERIMENT.md) and [measurement limits](MEASUREMENT_LIMITS.md) explain denominator and interpretation rules.", "",
              "## Delivered evidence", "",
              "- [Final comparison and provenance](comparison/comparison.json), [readable measured tables](comparison/MEASURED.md), [CSV outcome ledger](comparison/outcome-ledger.csv), [PNG curve](comparison/saturation-curves.png) and [SVG curve](comparison/saturation-curves.svg).",
              "- [Combined ledger for all 30,690 revision observations](all-revisions-outcome-ledger.csv), retaining original outcome and reconciliation reason, with [per-revision totals and raw-ledger hashes](ALL_REVISIONS.json).",
              "- Raw outcome ledgers: [baseline](baseline/outcome-ledger.jsonl), [iteration 1](candidate/outcome-ledger.jsonl), [final candidate](candidate-final/outcome-ledger.jsonl). Reconciled baseline/final copies are in comparison; originals remain unchanged.",
              "- Exact envelope receipts: [baseline](baseline/resource-envelope.json), [iteration 1](candidate/resource-envelope.json), [final](candidate-final/resource-envelope.json).",
              "- [First complete comparison](iteration-1-comparison/comparison.json) and all three raw curve files, point boundaries, offers, queue ages, process samples, SQL/transaction/handler spans, auth transport observations and run receipts in the adjacent revision directories.",
              "- Large raw streams may be losslessly gzip-compressed after measurement; decompressed hashes and artifact hashes are retained. The analyzer accepts spans.jsonl or spans.jsonl.gz. Raw outcome ledgers remain directly readable.", "",
    ]
    (args.evidence / "REPORT.md").write_text("\n".join(lines))
    print(json.dumps({"report": "REPORT.md", "finalCohortGain": gain, "finalWindowGain": window_gain, "qualifiedFor100xClaim": False}))


if __name__ == "__main__":
    main()
