#!/usr/bin/env python3
"""Independently join raw fault exports to the provider journal; no app imports."""
import csv
import hashlib
import json
import sys
from collections import Counter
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


def main():
    root = Path(__file__).resolve().parents[2]
    source = Path(sys.argv[1]) if len(sys.argv) > 1 else root / "verification/budget-ledger/results/signed-faults"
    output = Path(sys.argv[2]) if len(sys.argv) > 2 else source / "independent-reconciliation"
    output.mkdir(parents=True, exist_ok=True)
    names = ["cases", "provider-journal", "provider_budget_dispatches", "provider_budget_reservations",
             "provider_budget_dispatch_debits", "provider_budget_settlements", "provider_budget_grants",
             "capability_runs", "job_delivery_attempts", "jobs", "authority", "result"]
    raw = {name: (source / (name + ".json")).read_bytes() for name in names}
    data = {name: json.loads(content) for name, content in raw.items()}
    receipt = data["result"]
    assert receipt["status"] == "PASS" and receipt["sourcesUnchanged"]
    assert receipt["before"] == receipt["after"]
    for item in receipt["before"]:
        assert hashlib.sha256((root / item["path"]).read_bytes()).hexdigest() == item["sha256"], item["path"]
    cases = unique(data["cases"], "runId")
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
                       "reserved_submissions": 1, "debit_state": debit["state"], "rehydrated_fixture": historical,
                       "wire_posts": len(own_posts), "wire_reads": len(own_wire) - len(own_posts),
                       "provider_remote_id": own_posts[0]["acceptedRemoteId"] if own_posts else None,
                       "durable_settlements": len(own_facts), "delivery_attempts": len(own_deliveries),
                       "recovery_deliveries": max(0, len(own_deliveries) - 1), "run_status": run["status"],
                       "deadline_success": succeeded, "actual_money": None, "tokens": None})
    assert not data["provider_budget_grants"], "This fault trace has disjoint grants disabled"
    assert data["authority"]["invalid"]["status"] == 401 and data["authority"]["denied"]["status"] == 404
    by_case = {row["id"]: row for row in cases.values()}
    delayed = by_case["provider-acceptance-delayed-acknowledgement"]["beforeAck"]
    assert delayed["debits"][0]["state"] == "reserved" and not delayed["settlements"]
    lost = by_case["sigkill-after-provider-acceptance-before-ack"]["beforeReconciliation"]
    assert lost["debits"][0]["state"] == "reserved" and not lost["settlements"]
    for case_id in ["sigkill-after-reservation-before-wire", "sigkill-after-provider-acceptance-before-ack"]:
        assert by_case[case_id]["signal"] == "SIGKILL"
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
               "unusedGrantCapacity": 0, "durableSettlementRows": len(settlements),
               "deliveryAttempts": len(deliveries), "recoveryDeliveries": sum(row["recovery_deliveries"] for row in ledger),
               "leaseLostDeliveries": sum(row["outcome"] == "lease_lost" for row in deliveries.values()),
               "repeatedProviderCreates": sum(max(0, row["wire_posts"] - 1) for row in ledger),
               "deadlineSuccesses": sum(row["deadline_success"] for row in ledger), "offeredFaultCases": len(cases),
               "runStates": dict(Counter(row["run_status"] for row in ledger)), "debitsByAcceptedUtcDay": dict(day_totals),
               "actualMoney": None, "moneyKnownRows": 0, "moneyUnknownRows": len(debits), "tokens": None,
               "limitations": ["Controlled local provider evidence; no live billing or tokens are reported.",
                 "One prior-day row is an explicit stored-cut rehydration, not a new wire dispatch or real-time midnight passage.",
                 "Two unresolved holds are retained: one killed before wire without a durable no-send receipt, one prior-day unknown attempt.",
                 "Only one fault case succeeds as business work. Ledger settlement after provider readback does not mark the interrupted run successful.",
                 "This fault export omits api_rate_limits and opening balances. Counter equality is not established here; full replay and migration evidence cover that separate reconciliation.",
                 "Settlement rows are counted. Individual duplicate settlement invocations are not present in the raw journal."]}
    ledger.sort(key=lambda row: row["case"])
    (output / "debit-ledger.json").write_text(json.dumps(ledger, indent=2) + "\n")
    with (output / "debit-ledger.csv").open("w", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=list(ledger[0])); writer.writeheader(); writer.writerows(ledger)
    (output / "result.json").write_text(json.dumps(summary, indent=2) + "\n")
    print(json.dumps({key: value for key, value in summary.items() if key not in {"inputSha256", "limitations", "reconcilerSha256"}}, indent=2))


if __name__ == "__main__":
    main()
