#!/usr/bin/env python3
"""Independently join raw fault exports to the provider journal; no app imports."""
import csv
import hashlib
import json
import sys
from collections import Counter, defaultdict
from datetime import datetime, timedelta
from pathlib import Path


def instant(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def day(value):
    return value[:10]


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()


def unique(rows, field):
    values = {row[field]: row for row in rows}
    assert len(values) == len(rows), f"duplicate {field}"
    return values


def bucket(row):
    return row["tenant_id"], row["provider"], row["metric"], day(row["accepted_day"])


def conserve(tables, cap):
    """Rebuild daily totals and each grant from exported rows, not app code."""
    debits = unique(tables["provider_budget_reservations"], "id")
    grants = unique(tables["provider_budget_grants"], "id")
    opening, live, credit = Counter(), Counter(), Counter()
    bound = Counter()
    for row in tables["provider_budget_opening_balances"]:
        assert row["unit"] == "submissions" and int(row["quantity"]) >= 0
        opening[bucket(row)] += int(row["quantity"])
    for row in debits.values():
        assert row["unit"] == "submissions" and int(row["cap"]) == cap
        if row["state"] != "released" and not row["legacy_adopted"]:
            live[bucket(row)] += int(row["quantity"])
        if row["grant_id"]:
            grant = grants[row["grant_id"]]
            assert bucket(grant) == bucket(row) and int(grant["cap"]) == int(row["cap"])
            bound[grant["id"]] += int(row["quantity"])
    grant_rows = []
    for row in grants.values():
        assert row["unit"] == "submissions" and int(row["cap"]) == cap
        capacity, remaining, reclaimed = (int(row[field]) for field in ("capacity", "remaining", "reclaimed"))
        assert capacity > 0 and remaining >= 0 and reclaimed >= 0
        assert capacity == remaining + reclaimed + bound[row["id"]], "Grant capacity is not conserved"
        credit[bucket(row)] += remaining
        grant_rows.append({"grant_id": row["id"], "capacity": capacity, "remaining": remaining,
                           "reclaimed": reclaimed, "all_bound_debits_including_released": bound[row["id"]]})
    counters, markers = {}, {}
    for row in tables["api_rate_limits"]:
        parts = row["bucket_key"].split(":")
        assert parts[0] in {"budget", "budget-reservation"}
        assert parts[4] == day(row["window_started_at"])
        key = tuple(parts[1:5])
        if parts[0] == "budget":
            assert len(parts) == 5 and key not in counters
            counters[key] = int(row["count"])
        else:
            marker = key + (":".join(parts[5:]),)
            assert marker not in markers
            markers[marker] = int(row["count"])
    expected_markers = set()
    for row in debits.values():
        marker = bucket(row) + (row["reservation_key"],)
        expected_markers.add(marker)
        quantity = int(row["quantity"]) if row["state"] != "released" else 0
        assert markers.get(marker, 0) >= quantity if row["legacy_adopted"] else markers.get(marker, 0) == quantity
    # This controlled trace starts after the migration, with no legacy markers.
    assert set(markers) <= expected_markers, "Unmatched legacy reservation marker"
    daily_rows = []
    for key in sorted(set(opening) | set(live) | set(credit) | set(counters)):
        expected = opening[key] + live[key] + credit[key]
        assert counters.get(key, 0) == expected, "Daily counter does not equal opening + live debits + unused grants"
        assert expected <= cap, "Frozen hard quota exceeded"
        daily_rows.append({"tenant_id": key[0], "provider": key[1], "metric": key[2], "accepted_day": key[3],
                           "opening_submissions": opening[key], "active_nonadopted_debits": live[key],
                           "unused_grant_capacity": credit[key], "daily_counter": counters.get(key, 0), "cap": cap})
    return {"daily": daily_rows, "grants": sorted(grant_rows, key=lambda row: row["grant_id"])}


def verify_progress(case, runs, attempts, debits, journal, cap):
    before, during, after = (case[name] for name in ("beforeLocks", "whileLocked", "afterRelease"))
    conservation = {name: conserve(case[name], cap) for name in ("beforeLocks", "whileLocked", "afterRelease")}
    locks = case["locks"]
    assert instant(locks["acquiredAt"]) < instant(locks["releaseStartedAt"]) <= instant(locks["releasedAt"])
    observed = locks["observedDuring"]
    advisory = [row for row in observed if row["locktype"] == "advisory" and row["granted"] and row["mode"] == "ExclusiveLock"]
    assert len(advisory) == 1 and advisory[0]["classid"] is not None and advisory[0]["objid"] is not None
    for relation in ("api_rate_limits", "provider_budget_grants"):
        assert any(row["locktype"] == "relation" and row["relation"].split(".")[-1] == relation
                   and row["mode"] == "RowShareLock" and row["granted"] for row in observed if row["relation"])
    progress = [row for row in attempts.values() if row["owner_id"] == case["runId"]]
    assert len(progress) == 1
    attempt = progress[0]
    own_debits = [row for row in debits.values() if row["owner_id"] == case["runId"]]
    assert len(own_debits) == 1
    debit = own_debits[0]
    held_id = locks["heldGrant"]["id"]
    assert debit["grant_id"] and debit["grant_id"] != held_id and debit["state"] == "settled"
    grants_before, grants_during, grants_after = (unique(stage["provider_budget_grants"], "id") for stage in (before, during, after))
    assert set(grants_before) == set(grants_during) == set(grants_after), "Progress allocated another daily batch"
    assert locks["heldGrant"] == grants_before[held_id] == grants_during[held_id] == grants_after[held_id]
    changed = []
    for key, row in grants_before.items():
        old = {name: value for name, value in row.items() if name != "remaining"}
        new = {name: value for name, value in grants_during[key].items() if name != "remaining"}
        assert old == new and grants_during[key] == grants_after[key]
        delta = int(row["remaining"]) - int(grants_during[key]["remaining"])
        if delta:
            assert delta == 1 and key == debit["grant_id"]
            changed.append(key)
    assert changed == [debit["grant_id"]], "Exactly one different grant must fund progress"
    bucket_name = locks["dailyBucket"]
    counters = [next(row for row in stage["api_rate_limits"] if row["bucket_key"] == bucket_name) for stage in (before, during, after)]
    assert locks["heldCounter"] == counters[0] == counters[1] == counters[2]
    for table, key in (("provider_budget_reservations", "id"), ("provider_budget_dispatches", "attempt_id")):
        old, new, final = (unique(stage[table], key) for stage in (before, during, after))
        expected_id = debit["id"] if key == "id" else attempt["attempt_id"]
        assert set(new) - set(old) == {expected_id} and not set(old) - set(new)
        assert all(new[identity] == row for identity, row in old.items()) and new == final
    assert before["provider_budget_opening_balances"] == during["provider_budget_opening_balances"] == after["provider_budget_opening_balances"]
    commits = case["committed"]
    assert len(commits) == 1 and commits[0]["attempt_id"] == attempt["attempt_id"]
    assert instant(locks["acquiredAt"]) <= instant(attempt["created_at"]) <= instant(commits[0]["committed_at"]) < instant(locks["releaseStartedAt"])
    posts = [row for row in journal.values() if row["method"] == "POST" and row["ownerRunId"] == case["runId"]]
    assert len(posts) == 1 and instant(locks["acquiredAt"]) <= instant(posts[0]["at"]) < instant(locks["releaseStartedAt"])
    run = runs[case["runId"]]
    assert run["status"] == "SUCCEEDED" and instant(run["completed_at"]) < instant(locks["releaseStartedAt"])
    assert instant(run["completed_at"]) <= instant(case["originalDeadline"])
    assert runs[case["seed"]["runId"]]["status"] == "SUCCEEDED"
    return {"qualification": "SIGNED_HANDLER_PROGRESS_DURING_RECORDED_OPEN_BLOCKER_TRANSACTION",
            "progress_run_id": case["runId"], "seed_run_id": case["seed"]["runId"], "blocker_backend_pid": locks["backendPid"],
            "recorded_advisory_lock": advisory[0], "held_grant_id": held_id, "consumed_grant_id": debit["grant_id"],
            "blocker_window_ms": (instant(locks["releaseStartedAt"]) - instant(locks["acquiredAt"])).total_seconds() * 1000,
            "wire_post_at": posts[0]["at"], "settled_attempt_commit_at": commits[0]["committed_at"],
            "business_completed_at": run["completed_at"], "release_started_at": locks["releaseStartedAt"],
            "daily_counter_before_during_after": int(counters[0]["count"]), "new_grants_during_lock": 0,
            "consumed_existing_grant_capacity": 1, "conservation": conservation}


def main():
    root = Path(__file__).resolve().parents[2]
    source = Path(sys.argv[1]) if len(sys.argv) > 1 else root / "verification/budget-ledger/results/signed-faults"
    output = Path(sys.argv[2]) if len(sys.argv) > 2 else source / "independent-reconciliation"
    output.mkdir(parents=True, exist_ok=False)
    names = ["cases", "provider-journal", "provider_budget_dispatches", "provider_budget_reservations",
             "provider_budget_dispatch_debits", "provider_budget_settlements", "provider_budget_grants",
             "capability_runs", "job_delivery_attempts", "jobs", "authority", "result"]
    for optional in ("api_rate_limits", "provider_budget_opening_balances"):
        if (source / (optional + ".json")).exists():
            names.append(optional)
    raw = {name: (source / (name + ".json")).read_bytes() for name in names}
    data = {name: json.loads(content) for name, content in raw.items()}
    receipt = data["result"]
    assert receipt["status"] == "PASS" and receipt["sourcesUnchanged"]
    assert receipt["before"] == receipt["after"]
    for item in receipt["before"]:
        assert hashlib.sha256((root / item["path"]).read_bytes()).hexdigest() == item["sha256"], item["path"]
    scenarios = data["cases"]
    offered = list(scenarios)
    for scenario in scenarios:
        if "seed" in scenario:
            offered.append({**scenario["seed"], "id": scenario["id"] + ":seed"})
    cases = unique(offered, "runId")
    runs = unique(data["capability_runs"], "id")
    jobs = unique(data["jobs"], "id")
    attempts = unique(data["provider_budget_dispatches"], "attempt_id")
    debits = unique(data["provider_budget_reservations"], "id")
    settlements = unique(data["provider_budget_settlements"], "evidence_key")
    deliveries = unique(data["job_delivery_attempts"], "id")
    journal = unique(data["provider-journal"], "ordinal")
    links = data["provider_budget_dispatch_debits"]
    assert len({(row["tenant_id"], row["attempt_id"], row["reservation_id"]) for row in links}) == len(links)
    assert set(runs) == set(cases)
    assert all(row["job_id"] in {run["job_id"] for run in runs.values()} for row in deliveries.values())
    posts = [row for row in journal.values() if row["method"] == "POST"]
    reads = [row for row in journal.values() if row["method"] == "GET"]
    remote_operations = unique(posts, "acceptedRemoteId")
    for wire in posts:
        assert wire["ownerRunId"] == wire["input"]["metadata"]["finnor_run_id"]
        matches = [row for row in attempts.values() if row["owner_id"] == wire["ownerRunId"]]
        assert len(matches) == 1, "Every wire POST must bind to one exact reserved attempt"
        attempt = matches[0]
        assert instant(attempt["created_at"]) <= instant(wire["at"])
        for link in links:
            if link["attempt_id"] == attempt["attempt_id"]:
                assert instant(debits[link["reservation_id"]]["created_at"]) <= instant(wire["at"])
    for wire in reads:
        assert wire["remoteId"] in remote_operations
        assert remote_operations[wire["remoteId"]]["ownerRunId"] == wire["ownerRunId"]
    for fact in settlements.values():
        attempt = attempts[fact["attempt_id"]]
        assert fact["disposition"] == "accepted"
        assert fact["tenant_id"] == attempt["tenant_id"]
        expected = {"attemptId": fact["attempt_id"], "disposition": fact["disposition"],
                    "evidence": fact["evidence"], "providers": [attempt["provider"]]}
        assert digest(expected) == fact["evidence_digest"], "Evidence digest mismatch"
        remote = fact["evidence"]["providerRequestId"]
        assert remote_operations[remote]["ownerRunId"] == attempt["owner_id"]
        assert fact["evidence"]["actualMoney"] is None, "Missing provider money must remain unknown"
        linked = {row["reservation_id"] for row in links if row["attempt_id"] == fact["attempt_id"]}
        assert set(fact["reservation_ids"]) == linked
        assert all(debits[key]["state"] == "settled" for key in linked)
    ledger = []
    for attempt_id, attempt in attempts.items():
        run = runs[attempt["owner_id"]]
        case = cases[run["id"]]
        own_debits = [debits[row["reservation_id"]] for row in links if row["attempt_id"] == attempt_id]
        own_facts = [row for row in settlements.values() if row["attempt_id"] == attempt_id]
        own_deliveries = [row for row in deliveries.values() if row["job_id"] == run["job_id"]]
        own_wire = [row for row in journal.values() if row["ownerRunId"] == run["id"]]
        own_posts = [row for row in own_wire if row["method"] == "POST"]
        accepted_day = (instant(run["deadline_at"]) - timedelta(milliseconds=run["request"]["timeoutMs"])).date().isoformat()
        assert attempt["owner_kind"] == "capability_run" and attempt["provider"] == "parallel"
        assert attempt["tenant_id"] == run["tenant_id"] == receipt["tenant"]
        assert attempt["request_digest"] == run["request_digest"]
        assert day(attempt["accepted_day"]) == accepted_day
        assert run["deadline_at"] == case["originalDeadline"], "Accepted business deadline changed"
        assert jobs[run["job_id"]]["payload"]["runId"] == run["id"]
        assert len(own_debits) == 1 and len(own_posts) <= 1
        debit = own_debits[0]
        assert debit["first_attempt_id"] == attempt_id and debit["owner_id"] == run["id"]
        assert debit["tenant_id"] == attempt["tenant_id"] and day(debit["accepted_day"]) == accepted_day
        assert debit["unit"] == "submissions" and debit["metric"] == "capability_submissions"
        assert int(debit["quantity"]) == 1 and int(debit["cap"]) == receipt["limits"]["submissionCap"]
        assert not debit["legacy_adopted"] and debit["cap_source"] == "dispatch_admission"
        requested = attempt["evidence"]["requestedBudgets"]
        assert len(requested) == 1 and requested[0]["reservationKey"] == run["id"]
        assert requested[0]["cap"] == int(debit["cap"]) and requested[0]["quantity"] == int(debit["quantity"])
        historical = attempt["evidence"].get("qualification") == "REHYDRATED_ORIGINAL_PRIOR_DAY_CUT"
        if not historical:
            matched_delivery = [row for row in own_deliveries if row["claim_token"] == attempt["evidence"]["claimToken"]]
            assert len(matched_delivery) == 1 and int(matched_delivery[0]["claim_fence"]) == attempt["evidence"]["claimFence"]
            assert attempt["evidence"]["jobId"] == run["job_id"] and attempt["evidence"]["runId"] == run["id"]
        if own_posts:
            assert len(own_facts) == 1 and attempt["state"] == "accepted" and debit["state"] == "settled"
        else:
            assert not own_facts and attempt["state"] == "reserved" and debit["state"] == "reserved"
        succeeded = run["status"] == "SUCCEEDED"
        if succeeded:
            assert instant(run["completed_at"]) <= instant(run["deadline_at"])
        ledger.append({"case": case["id"], "run_id": run["id"], "attempt_id": attempt_id,
                       "reservation_id": debit["id"], "accepted_day": accepted_day, "cap_submissions": int(debit["cap"]),
                       "grant_id": debit["grant_id"],
                       "reserved_submissions": 1, "debit_state": debit["state"], "rehydrated_fixture": historical,
                       "wire_posts": len(own_posts), "wire_reads": len(own_wire) - len(own_posts),
                       "provider_remote_id": own_posts[0]["acceptedRemoteId"] if own_posts else None,
                       "durable_settlements": len(own_facts), "delivery_attempts": len(own_deliveries),
                       "recovery_deliveries": max(0, len(own_deliveries) - 1), "run_status": run["status"],
                       "deadline_success": succeeded, "actual_money": None, "tokens": None})
    assert len(ledger) == len(debits) == len(attempts) == len(cases)
    assert {row["reservation_id"] for row in ledger} == set(debits)
    assert len(links) == len(debits)
    assert data["authority"]["invalid"]["status"] == 401 and data["authority"]["denied"]["status"] == 404
    by_case = {row["id"]: row for row in scenarios}
    delayed = by_case["provider-acceptance-delayed-acknowledgement"]["beforeAck"]
    assert delayed["debits"][0]["state"] == "reserved" and not delayed["settlements"]
    lost = by_case["sigkill-after-provider-acceptance-before-ack"]["beforeReconciliation"]
    assert lost["debits"][0]["state"] == "reserved" and not lost["settlements"]
    for case_id in ["sigkill-after-reservation-before-wire", "sigkill-after-provider-acceptance-before-ack"]:
        assert by_case[case_id]["signal"] == "SIGKILL"
    progress_case = by_case.get("disjoint-grants-progress-through-signed-worker")
    progress = None
    if progress_case:
        assert "api_rate_limits" in data and "provider_budget_opening_balances" in data
        progress = verify_progress(progress_case, runs, attempts, debits, journal, receipt["limits"]["submissionCap"])
        disjoint_runs = {progress_case["runId"], progress_case["seed"]["runId"]}
        assert all(bool(row["grant_id"]) == (row["run_id"] in disjoint_runs) for row in ledger)
    else:
        assert not data["provider_budget_grants"], "Unexpected disjoint grant scenario"
    conservation = conserve(data, receipt["limits"]["submissionCap"]) if "api_rate_limits" in data else None
    broader_cut = None
    broad_files = [source.parent / name for name in ("sources-before.json", "sources-after.json", "runner-receipt.json")]
    if all(path.exists() for path in broad_files):
        broad_raw = {path.name: path.read_bytes() for path in broad_files}
        for name, content in broad_raw.items():
            raw["../" + name.removesuffix(".json")] = content
        broad_before, broad_after = (unique(json.loads(broad_raw[name]), "path") for name in ("sources-before.json", "sources-after.json"))
        changed = sorted(path for path in set(broad_before) | set(broad_after) if broad_before.get(path) != broad_after.get(path))
        assert not set(changed) & {row["path"] for row in receipt["before"]}, "Signed-handler dependency changed during the run"
        assert set(changed) <= {"verification/budget-ledger/offline-attribution-v2.py"}, "Unexpected concurrent source edit"
        broader_cut = {"source_count_before": len(broad_before), "source_count_after": len(broad_after),
                       "changed_paths": changed, "handler_dependency_cut_unchanged": True,
                       "qualification": "Independent offline CPU analyzer changed during the wider source cut; signed handler dependencies stayed identical." if changed else "Full source cut unchanged."}
    day_totals = Counter()
    for row in ledger:
        day_totals[row["accepted_day"]] += row["reserved_submissions"]
    assert all(value <= receipt["limits"]["submissionCap"] for value in day_totals.values())
    summary = {"schema": "finnor.independent-signed-fault-reconciliation.v1", "status": "PASS", "productionModulesImported": False,
               "inputSha256": {name + ".json": hashlib.sha256(content).hexdigest() for name, content in raw.items()},
               "reconcilerSha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
               "physicalWirePosts": len(posts), "providerReads": len(reads), "providerAcceptedRemoteIds": len(remote_operations),
               "durableAdmissionRows": len(attempts), "liveHandlerAdmissionRows": sum(not row["rehydrated_fixture"] for row in ledger),
               "rehydratedPriorDayRows": sum(row["rehydrated_fixture"] for row in ledger),
               "submissionDebits": len(debits), "settledSubmissions": sum(row["state"] == "settled" for row in debits.values()),
               "unresolvedHeldSubmissions": sum(row["state"] == "reserved" for row in debits.values()),
               "releasedSubmissions": sum(row["state"] == "released" for row in debits.values()),
               "unusedGrantCapacity": sum(int(row["remaining"]) for row in data["provider_budget_grants"]),
               "grantRows": len(data["provider_budget_grants"]), "reclaimedGrantCapacity": sum(int(row["reclaimed"]) for row in data["provider_budget_grants"]),
               "durableSettlementRows": len(settlements),
               "deliveryAttempts": len(deliveries), "recoveryDeliveries": sum(row["recovery_deliveries"] for row in ledger),
               "leaseLostDeliveries": sum(row["outcome"] == "lease_lost" for row in deliveries.values()),
               "repeatedProviderCreates": sum(max(0, row["wire_posts"] - 1) for row in ledger),
               "deadlineSuccesses": sum(row["deadline_success"] for row in ledger), "offeredFaultCases": len(scenarios), "offeredRunsIncludingSeed": len(cases),
               "runStates": dict(Counter(row["run_status"] for row in ledger)), "debitsByAcceptedUtcDay": dict(day_totals),
               "counterAndGrantConservation": conservation is not None, "signedDisjointProgress": progress is not None,
               "broaderSourceCut": broader_cut,
               "actualMoney": None, "moneyKnownRows": 0, "moneyUnknownRows": len(debits), "tokens": None,
               "limitations": ["Controlled local provider evidence; no live billing or tokens are reported.",
                 "One prior-day row is an explicit stored-cut rehydration, not a new wire dispatch or real-time midnight passage.",
                 "Two unresolved holds are retained: one killed before wire without a durable no-send receipt, one prior-day unknown attempt.",
                 "Business successes, seed work and unknown interrupted runs are counted separately. Provider readback settlement does not mark an interrupted run successful.",
                 "Counter and grant equality are established only when their raw tables are exported; older four-case receipts lack that independent evidence.",
                 "The disjoint lock window uses the blocker's recorded SQL results, pg_locks and final version commit timestamp. PostgreSQL's lock view does not enumerate uncontended tuple locks.",
                 "Settlement rows are counted. Individual duplicate settlement invocations are not present in the raw journal."]}
    ledger.sort(key=lambda row: row["case"])
    (output / "debit-ledger.json").write_text(json.dumps(ledger, indent=2) + "\n")
    (output / "conservation.json").write_text(json.dumps(conservation, indent=2) + "\n")
    (output / "signed-disjoint-progress.json").write_text(json.dumps(progress, indent=2) + "\n")
    with (output / "debit-ledger.csv").open("w", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=list(ledger[0])); writer.writeheader(); writer.writerows(ledger)
    (output / "result.json").write_text(json.dumps(summary, indent=2) + "\n")
    print(json.dumps({key: value for key, value in summary.items() if key not in {"inputSha256", "limitations", "reconcilerSha256"}}, indent=2))


if __name__ == "__main__":
    main()
