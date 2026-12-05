#!/usr/bin/env python3
"""Offline independent reconciliation of the controlled second-budget case.

Uses exported PostgreSQL rows and actual driver/provider journals only. It does
not import application code, contact a provider, or use test assertions as debit
evidence. The external Shinka engine in this case is explicitly controlled.
"""
from __future__ import annotations

import argparse
import copy
import csv
import hashlib
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
import re
import sys


class ProofError(ValueError):
    pass


def require(condition, message):
    if not condition:
        raise ProofError(message)


def integer(value):
    require(not isinstance(value, bool) and re.fullmatch(r"-?\d+", str(value)) is not None,
            f"Exact integer required: {value!r}")
    return int(value)


def instant(value):
    require(isinstance(value, str), "Timestamp must be a string")
    result = datetime.fromisoformat(value.replace("Z", "+00:00"))
    require(result.tzinfo is not None, "Timestamp must have a time zone")
    return result.astimezone(timezone.utc)


def day(value):
    if isinstance(value, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
        return value
    return instant(value).date().isoformat()


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def digest(value):
    return hashlib.sha256(canonical(value).encode()).hexdigest()


def one(values, label):
    require(len(values) == 1, f"Expected one {label}, observed {len(values)}")
    return values[0]


def equivalent(first, second):
    return sorted(map(canonical, first)) == sorted(map(canonical, second))


def sql_text(row):
    return " ".join(row["query"].lower().replace('"', "").split())


def is_insert(row, table):
    return re.match(r"insert into finnor_os\." + re.escape(table) + r"\s*\(", sql_text(row)) is not None


def success(row, count=None):
    require(row.get("error") is None and isinstance(row.get("result"), dict),
            f"Query {row.get('ordinal')} lacks a successful driver result")
    if count is not None:
        require(integer(row["result"]["rowCount"]) == count,
                f"Query {row['ordinal']} affected the wrong number of rows")
    return row["result"]["rows"]


def inserted_values(row, table):
    """Decode the actual positional parameters of a simple VALUES insertion."""
    text = sql_text(row)
    match = re.search(r"insert into finnor_os\." + re.escape(table) + r"\s*\(([^)]+)\)\s*values\s*\(([^)]+)\)", text)
    require(match is not None, f"Unrecognized {table} INSERT witness")
    columns = [part.strip() for part in match.group(1).split(",")]
    parameters = re.findall(r"\$(\d+)", match.group(2))
    require(len(columns) == len(parameters), f"Non-positional {table} INSERT witness")
    return dict(zip(columns, (row["values"][int(index) - 1] for index in parameters)))


PROVIDER_TABLES = ["provider_budget_opening_balances", "provider_budget_dispatches",
                   "provider_budget_reservations", "provider_budget_dispatch_debits",
                   "provider_budget_settlements", "provider_budget_grants", "api_rate_limits"]
OTHER_TABLES = ["capability_runs", "capability_run_events", "jobs", "job_delivery_attempts",
                "authority_states", "authority_decisions", "llm_usage_attempts", "llm_calls"]
STAGES = ["before-seed", "after-seed", "after-refusal"]
ROOT_FILES = ["run-cases", "query-journal", "provider-journal", "adapter-journal", "environment",
              "database-environment", "role-evidence", "auth-observed", "result", "runner-result",
              "source-identity", "sources-before", "sources-after", "vitest"]


def load(directory):
    names = [name + ".json" for name in ROOT_FILES]
    names += [f"{stage}/{table}.json" for stage in STAGES for table in PROVIDER_TABLES + OTHER_TABLES + ["snapshot"]]
    data, hashes = {}, []
    for name in names:
        content = (directory / name).read_bytes()
        data[name] = json.loads(content)
        hashes.append({"path": name, "sha256": hashlib.sha256(content).hexdigest(), "bytes": len(content)})
    return data, hashes


def transactions(journal):
    current, by_query = {}, {}
    for index, row in enumerate(journal):
        require(row["ordinal"] == index, "Driver journal ordinal gap or duplicate")
        require(row.get("backendPid") is not None and row.get("databaseUser"), "Driver connection identity missing")
        require(row.get("completedAt") and instant(row["completedAt"]) >= instant(row["startedAt"]), "Incomplete driver observation")
        pid, text = row["backendPid"], sql_text(row)
        if re.match(r"begin\b", text):
            require(pid not in current, "Nested unclosed transaction on one backend")
            current[pid] = {"start": row, "rows": [], "end": None}
        if pid in current:
            current[pid]["rows"].append(row)
            by_query[index] = current[pid]
        if text in ("commit", "rollback"):
            require(pid in current, "Transaction end has no observed beginning")
            current[pid]["end"] = row
            del current[pid]
    require(not current, "Journal leaves an observed transaction open")
    return by_query


def audit(data):
    get = lambda name: data[name + ".json"]
    table = lambda stage, name: data[f"{stage}/{name}.json"]
    environment, cases = get("environment"), get("run-cases")
    tenant, principal = environment["tenant"], environment["principal"]
    caps = {"modal": 8, "shinka": 1}
    require(environment["constantCaps"] == caps and environment["disjointGrants"] is True,
            "Finite proof quotas or disjoint mode changed")
    require(environment["authDevBypassAtClose"] == "0" and environment["failed"] is False, "Fixture bypassed auth or failed")
    require(environment["node"] == "v22.22.3", "Qualification did not use pinned Node22")
    require(get("result")["status"] == "PASS", "Handler qualification failed")
    runner, tests = get("runner-result"), get("vitest")
    require(runner["status"] == "PASS" and runner["childExitCode"] == 0 and runner["sourceStable"] is True,
            "Runner source or execution failed")
    require(tests["success"] is True and tests["numPassedTests"] == 1 and tests["numFailedTests"] == 0
            and tests["numPendingTests"] == 0, "Actual Vitest result did not pass its one case")
    sources = get("sources-before")
    require(sources == get("sources-after") and len(sources) == runner["files"], "Source inventory changed")
    source_paths = {row["path"] for row in sources}
    for path in ["packages/tools/src/provider-budget-ledger.ts", "packages/orchestration/src/capabilities/execution.ts",
                 "packages/orchestration/src/capabilities/budget-accounting.ts", "packages/orchestration/src/capabilities/job-claim.ts",
                 "apps/worker/src/queue.ts", "apps/worker/src/handlers/run-capability-provider.ts",
                 "tests/integration/provider-budget-second-refusal.test.ts"]:
        require(path in source_paths, f"Required owner source absent from inventory: {path}")
    catalog = {row["rolname"]: row for row in get("database-environment")["roles"]}
    for role in ["finnor_app", "finnor_worker"]:
        require(role in catalog and catalog[role]["rolsuper"] is False and catalog[role]["rolbypassrls"] is False,
                "Qualification role bypasses the owning database boundary")
    for phase in ["seed", "refusal"]:
        for suffix, role in [("signed-intake", "finnor_app"), ("worker", "finnor_worker")]:
            require(one([r for r in get("role-evidence") if r["label"] == f"{phase}:{suffix}"], "role observation")["role"] == role,
                    "Runtime role differs from signed intake/worker scope")
    auth = get("auth-observed")
    # getClaims can reject a malformed token before contacting the fixture auth
    # server. Its callback refusal count is not the API's refusal denominator.
    require(integer(auth["signatureRefusals"]) >= 0 and integer(auth["userRequests"]) >= 5,
            "Signed authentication was not exercised for both owners and readbacks")
    require(sum(r["operation"] == "POST /api/capabilities/runs" and r["status"] == 202 for r in auth["apiRequests"]) == 2,
            "Signed accepted-offer denominator differs")
    require(any(r["status"] == 401 for r in auth["apiRequests"]) and any(r["status"] == 404 for r in auth["apiRequests"]),
            "Invalid-credential or foreign-principal control is missing")
    for stage in STAGES:
        snapshot = table(stage, "snapshot")
        require(snapshot["tenant"] == tenant and snapshot["caps"] == caps, "Snapshot scope or cap changed")
        for name in PROVIDER_TABLES + OTHER_TABLES:
            require(isinstance(table(stage, name), list), "Original table array missing")
            if name != "api_rate_limits":
                require(all(row["tenant_id"] == tenant for row in table(stage, name)), "Cross-tenant export row")
        require(not table(stage, "llm_usage_attempts") and not table(stage, "llm_calls"), "Unexpected model invocation/usage in controlled adapter case")
    for name in PROVIDER_TABLES:
        require(not table("before-seed", name), "Budget state was manually pre-seeded")
        require(equivalent(table("after-seed", name), table("after-refusal", name)), f"Prior accepted budget state changed: {name}")

    journal = get("query-journal")
    tx_by_query = transactions(journal)
    roles_by_phase, run_rows, deliveries, run_events = {}, {}, {}, {}
    for phase, status in [("seed", "SUCCEEDED"), ("refusal", "FAILED")]:
        case = cases[phase]
        row = one([r for r in table("after-refusal", "capability_runs") if r["id"] == case["runId"]], phase + " run")
        run_rows[phase] = row
        require(case["intake"]["status"] == 202 and case["intake"]["body"]["run"]["id"] == row["id"], "Signed intake/run mismatch")
        require(row["tenant_id"] == tenant and row["principal_id"] == principal and row["kind"] == "shinka_evolve", "Run owner mismatch")
        require(row["status"] == status and row["job_id"] == case["jobId"], "Wrong terminal run or job")
        require(row["request_digest"] == case["requestDigest"] == digest({"request": row["request"], "sources": row["sources"]}), "Request/source digest mismatch")
        require(integer(row["request"]["timeoutMs"]) == integer(case["input"]["timeoutMs"]) == 60000, "Original timeout changed")
        for key in case["input"]:
            require(row["request"].get(key) == case["input"][key], "Accepted request differs from signed input")
        require(instant(row["deadline_at"]) == instant(case["originalDeadline"]), "Original accepted deadline moved")
        accepted_day = (instant(row["deadline_at"]) - timedelta(milliseconds=60000)).date().isoformat()
        require(case["acceptedDay"] == accepted_day, "Accepted UTC day was not derived from the original run clock")
        require(instant(row["completed_at"]) < instant(row["deadline_at"]) and instant(case["worker"]["completedAt"]) < instant(row["deadline_at"]), "Run exceeded its original deadline")
        require(case["readback"]["status"] == 200 and case["readback"]["body"]["run"]["status"] == status, "Signed readback differs from canonical run")
        decision = one([r for r in table("after-refusal", "authority_decisions") if r["id"] == row["authority_decision_id"]], "original authority decision")
        require(row["authority_decision_id"] == case["originalAuthorityDecisionId"] and decision["employee_id"] == principal
                and decision["outcome"] == "allowed" and decision["operation"] == "execution"
                and decision["capability"] == "capability:shinka_evolve" and decision["risk"] == "high", "Original authority binding differs")
        revision = one(table("after-refusal", "authority_states"), "tenant authority state")["revision"]
        require(integer(decision["authority_revision"]) == integer(revision), "Authority revision changed")
        job = one([r for r in table("after-refusal", "jobs") if r["id"] == case["jobId"]], "run job")
        require(job["type"] == "run_capability_provider_v1" and job["status"] == "completed" and integer(job["attempts"]) == 1,
                "Job was not one actual completed delivery")
        require(job["payload"]["tenantId"] == tenant and job["payload"]["principalId"] == principal and job["payload"]["runId"] == row["id"], "Job payload owner mismatch")
        delivery = one([r for r in table("after-refusal", "job_delivery_attempts") if r["job_id"] == job["id"]], "physical queue delivery")
        require(delivery["outcome"] == "completed" and integer(delivery["claim_fence"]) == integer(job["claim_fence"])
                and row["worker_claim_token"] == delivery["claim_token"], "Actual queue claim/fence mismatch")
        deliveries[phase] = delivery
        events = [r for r in table("after-refusal", "capability_run_events") if r["run_id"] == row["id"]]
        run_events[phase] = events
        claimed = one([r for r in events if r["kind"] == "CLAIMED"], "claim event")
        require(claimed["body"]["jobId"] == job["id"] and integer(claimed["body"]["claimFence"]) == integer(delivery["claim_fence"]), "Claim event differs from actual delivery")
    require(cases["seed"]["acceptedDay"] == cases["refusal"]["acceptedDay"], "Finite case crossed UTC quota days")
    accepted_day = cases["seed"]["acceptedDay"]
    require(run_rows["refusal"]["failure_code"] == "PROVIDER_DAILY_SUBMISSION_LIMIT" and run_rows["refusal"]["remote_state"] == {}, "Refusal published a phantom checkpoint")
    require(not [e for e in run_events["refusal"] if e["kind"] in ("PROVIDER_DISPATCH", "PROVIDER_ACCEPTED", "COMPLETED")], "Refused run has committed provider effects")
    require(one([e for e in run_events["refusal"] if e["kind"] == "FAILED"], "refusal event")["body"]["failureCode"] == "PROVIDER_DAILY_SUBMISSION_LIMIT", "Wrong final handler refusal")

    dispatch_writes, dispatch_values, checkpoint_txs, witness = {}, {}, {}, {}
    for phase in ["seed", "refusal"]:
        case, delivery = cases[phase], deliveries[phase]
        q = one([r for r in journal if r["phase"] == phase and is_insert(r, "provider_budget_dispatches")], phase + " dispatch write")
        success(q, 1)
        values = inserted_values(q, "provider_budget_dispatches")
        evidence = json.loads(values["evidence"])
        child = "controlled-child:" + case["runId"]
        operation = "shinka_evolve:" + case["runId"] if phase == "seed" else "modal:" + child + ":create"
        provider = "shinka" if phase == "seed" else "modal"
        state = {"provider": "shinka", "phase": "dispatching", "optimizerRunId": case["runId"], "sandboxes": []}
        if phase == "refusal":
            state["sandboxes"] = [{"physicalId": child, "state": {"provider": "modal", "phase": "dispatching", "stage": "creating"}}]
        attempt = case["runId"] + ":" + delivery["claim_token"] + ":" + operation
        require(success(q, 1) == [{"attempt_id": attempt}], "Dispatch INSERT returned a different attempt")
        require(values["tenant_id"] == tenant and values["owner_kind"] == "capability_run" and values["owner_id"] == case["runId"]
                and values["work_id"] is None and values["attempt_id"] == attempt and values["provider"] == provider
                and values["operation"] == operation and values["request_digest"] == case["requestDigest"]
                and day(values["accepted_day"]) == accepted_day, "Dispatch is not bound to the exact owner/claim/day")
        require(evidence["runId"] == case["runId"] and evidence["jobId"] == case["jobId"] and evidence["claimToken"] == delivery["claim_token"]
                and integer(evidence["claimFence"]) == integer(delivery["claim_fence"]) and evidence["workerId"] == delivery["worker_id"]
                and evidence["requestDigest"] == case["requestDigest"] and evidence["stateDigest"] == digest(state), "Dispatch evidence differs from actual owner/state")
        expected = [{"provider": "shinka", "metric": "capability_submissions", "unit": "submissions", "reservationKey": case["runId"], "quantity": 1, "cap": 1}]
        if phase == "refusal":
            expected.insert(0, {"provider": "modal", "metric": "capability_submissions", "unit": "submissions", "reservationKey": case["runId"] + ":" + child, "quantity": 1, "cap": 8})
        require(evidence["requestedBudgets"] == expected, "Sorted exact requested budgets differ")
        tx = tx_by_query.get(q["ordinal"])
        require(tx is not None and tx["end"] is not None, "Dispatch transaction boundary missing")
        require(all(r["databaseUser"] == "finnor_worker" for r in tx["rows"]), "Checkpoint did not use the real worker connection role")
        for r in tx["rows"]:
            success(r)
        before = [r for r in tx["rows"] if r["ordinal"] < q["ordinal"]]
        require(any("set_config('app.tenant_id'" in sql_text(r) and r["values"] == [tenant] for r in before), "Tenant context setup absent")
        require(any("set_config('app.user_id'" in sql_text(r) and r["values"] == [principal] for r in before), "Principal context setup absent")
        claim = one([r for r in before if "from finnor_os.jobs" in sql_text(r) and "lease_expires_at>clock_timestamp()" in sql_text(r)
                     and "for share" in sql_text(r)], "current-claim fence")
        require(claim["values"] == [case["jobId"], tenant, delivery["claim_token"], integer(delivery["claim_fence"]), delivery["worker_id"]]
                and success(claim, 1) == [{"id": case["jobId"]}], "Current claim did not match the exact delivery")
        principal_check = one([r for r in before if "from finnor_os.users" in sql_text(r) and "status='active'" in sql_text(r) and "for share" in sql_text(r)], "active-principal fence")
        require(principal_check["values"] == [tenant, principal] and success(principal_check, 1) == [{"id": principal}], "Active owner principal fence differs")
        revision_check = one([r for r in before if "select revision from finnor_os.authority_states" in sql_text(r) and "for share" in sql_text(r)], "authority revision fence")
        require(revision_check["values"] == [tenant] and integer(success(revision_check, 1)[0]["revision"]) == integer(revision), "Current authority revision fence differs")
        savepoint = one([r for r in before if sql_text(r) == "savepoint provider_budget_dispatch"], "budget savepoint")
        dispatch_writes[phase], dispatch_values[phase], checkpoint_txs[phase] = q, values, tx
        witness[phase] = {"backendPid": q["backendPid"], "begin": tx["start"]["ordinal"], "claimFence": claim["ordinal"],
                          "principalFence": principal_check["ordinal"], "authorityFence": revision_check["ordinal"], "savepoint": savepoint["ordinal"],
                          "dispatchInsert": q["ordinal"], "end": tx["end"]["ordinal"], "attemptId": attempt}

    # Independently reconcile committed consumption and provider acknowledgement.
    final = lambda name: table("after-refusal", name)
    committed = one(final("provider_budget_dispatches"), "committed dispatch")
    debit = one(final("provider_budget_reservations"), "committed debit")
    grant = one(final("provider_budget_grants"), "committed grant")
    link = one(final("provider_budget_dispatch_debits"), "committed dispatch/debit link")
    settlement = one(final("provider_budget_settlements"), "committed settlement")
    require(not final("provider_budget_opening_balances"), "Unexpected opening balance")
    seed_values = dispatch_values["seed"]
    for key in ["tenant_id", "attempt_id", "owner_kind", "owner_id", "work_id", "provider", "operation", "request_digest"]:
        require(committed[key] == seed_values[key], "Committed dispatch differs from its actual write")
    require(committed["evidence"] == json.loads(seed_values["evidence"]) and committed["state"] == "accepted"
            and day(committed["accepted_day"]) == accepted_day, "Committed dispatch facts differ")
    require(debit["tenant_id"] == tenant and debit["provider"] == "shinka" and debit["owner_kind"] == "capability_run"
            and debit["owner_id"] == cases["seed"]["runId"] and debit["first_attempt_id"] == committed["attempt_id"]
            and debit["work_id"] is None and debit["reservation_key"] == cases["seed"]["runId"] and day(debit["accepted_day"]) == accepted_day
            and integer(debit["cap"]) == 1 and integer(debit["quantity"]) == 1 and debit["state"] == "settled"
            and debit["unit"] == "submissions" and debit["metric"] == "capability_submissions"
            and debit["legacy_adopted"] is False and debit["cap_source"] == "dispatch_admission", "Prior accepted debit is not exact")
    require(grant["id"] == debit["grant_id"] and grant["provider"] == "shinka" and grant["metric"] == "capability_submissions"
            and grant["unit"] == "submissions" and day(grant["accepted_day"]) == accepted_day and integer(grant["cap"]) == 1
            and integer(grant["remaining"]) == integer(grant["reclaimed"]) == 0
            and integer(grant["capacity"]) == integer(grant["remaining"]) + integer(grant["reclaimed"]) + integer(debit["quantity"]) == 1,
            "Committed grant conservation differs")
    require(link == {"tenant_id": tenant, "attempt_id": committed["attempt_id"], "reservation_id": debit["id"]}, "Committed dispatch/debit ownership differs")
    require(settlement["attempt_id"] == committed["attempt_id"] and settlement["reservation_ids"] == [debit["id"]]
            and settlement["disposition"] == "accepted", "Settlement does not bind its exact debit")
    facts = settlement["evidence"]
    require(facts["provider"] == "shinka" and facts["operation"] == committed["operation"] and facts["requestDigest"] == cases["seed"]["requestDigest"]
            and facts["providerRequestId"] is None and facts["actualMoney"] is None
            and facts["actualMoneyReason"] == "PROVIDER_CHARGE_NOT_REPORTED", "Unwitnessed provider ID or money was invented")
    require(facts["providerState"] == {"provider": "shinka", "phase": "accepted", "optimizerRunId": cases["seed"]["runId"], "sandboxes": []},
            "Settlement provider state differs from the actual accepted operation")
    require(settlement["evidence_key"] == committed["attempt_id"] + ":" + digest(facts), "Settlement idempotency key differs from its exact evidence")
    require(settlement["evidence_digest"] == digest({"attemptId": committed["attempt_id"], "disposition": "accepted", "evidence": facts, "providers": ["shinka"]}), "Settlement evidence digest differs")
    provider = one(get("provider-journal"), "actual provider request")
    require(provider["ordinal"] == 0 and provider["phase"] == "seed" and provider["method"] == "POST"
            and provider["path"] == "/controlled-shinka/accept", "Extra, refused-run or unexpected provider request")
    accepted = provider["response"]
    require(accepted["status"] == 200 and accepted["body"]["accepted"] is True, "Actual provider response did not accept")
    require(provider["acceptedRunId"] == provider["body"]["runId"] == accepted["body"]["optimizerRunId"]
            == facts["providerState"]["optimizerRunId"] == cases["seed"]["runId"], "Provider acceptance owner differs")
    require(provider["acceptedRequestDigest"] == provider["body"]["requestDigest"] == accepted["body"]["requestDigest"]
            == facts["requestDigest"], "Independent provider acceptance digest differs")
    seed_tx = checkpoint_txs["seed"]
    require(sql_text(seed_tx["end"]) == "commit" and instant(seed_tx["end"]["completedAt"]) <= instant(provider["at"])
            < instant(cases["seed"]["originalDeadline"]), "Provider send preceded durable admission or outlived original deadline")
    update = one([r for r in seed_tx["rows"] if sql_text(r).startswith("update finnor_os.capability_runs set remote_state=")], "successful final checkpoint fence")
    require("deadline_at>clock_timestamp()" in sql_text(update) and "worker_claim_token=" in sql_text(update)
            and update["values"][1:] == [tenant, cases["seed"]["runId"], cases["seed"]["jobId"], deliveries["seed"]["claim_token"]]
            and success(update, 1) == [{"id": cases["seed"]["runId"]}], "Successful checkpoint deadline/claim fence differs")
    require(update["ordinal"] > dispatch_writes["seed"]["ordinal"], "Checkpoint update preceded reservation")
    counters = final("api_rate_limits")
    bucket = f"budget:{tenant}:shinka:capability_submissions:{accepted_day}"
    marker = f"budget-reservation:{tenant}:shinka:capability_submissions:{accepted_day}:{cases['seed']['runId']}"
    require(len(counters) == 2 and {r["bucket_key"] for r in counters} == {bucket, marker}, "Unexpected daily/marker counters")
    for row in counters:
        require(integer(row["count"]) == 1 and instant(row["window_started_at"]) == instant(accepted_day + "T00:00:00Z"), "Quota counter differs from one submission")

    # The first budget's writes must really execute, then disappear atomically.
    refusal_tx = checkpoint_txs["refusal"]
    refusal_rows = refusal_tx["rows"]
    modal_write = one([r for r in refusal_rows if is_insert(r, "provider_budget_reservations")], "transient Modal debit INSERT")
    modal = one(success(modal_write, 1), "returned transient Modal debit")
    modal_values = inserted_values(modal_write, "provider_budget_reservations")
    for key, value in modal_values.items():
        require((day(modal[key]) == day(value)) if key == "accepted_day" else
                (integer(modal[key]) == integer(value)) if key in ("cap", "quantity") else modal[key] == value,
                "Transient debit differs from actual bound INSERT values")
    denied_values = dispatch_values["refusal"]
    require(modal["tenant_id"] == tenant and modal["owner_kind"] == "capability_run" and modal["owner_id"] == cases["refusal"]["runId"]
            and modal["first_attempt_id"] == denied_values["attempt_id"] and modal["work_id"] is None and modal["provider"] == "modal"
            and modal["metric"] == "capability_submissions" and modal["unit"] == "submissions" and integer(modal["cap"]) == 8
            and integer(modal["quantity"]) == 1 and modal["state"] == "reserved" and day(modal["accepted_day"]) == accepted_day
            and modal["legacy_adopted"] is False and modal["cap_source"] == "dispatch_admission", "First budget was not a new exact Modal debit")
    expected_key = cases["refusal"]["runId"] + ":controlled-child:" + cases["refusal"]["runId"]
    require(modal["reservation_key"] == expected_key, "Modal child reservation key differs")
    grants = one([r for r in refusal_rows if is_insert(r, "provider_budget_grants")], "new Modal grant allocation")
    success(grants, 8)
    require(grants["values"][:6] == [tenant, "modal", "capability_submissions", "submissions", accepted_day, 8], "New allocation scope/day/cap differs")
    grant_rows = json.loads(grants["values"][6])
    require(len(grant_rows) == 8 and len({r["id"] for r in grant_rows}) == 8
            and all(integer(r["capacity"]) == integer(r["remaining"]) == 1 for r in grant_rows), "First allocation did not create exactly eight disjoint submission credits")
    require(modal["grant_id"] in {r["id"] for r in grant_rows} and grant["id"] not in {r["id"] for r in grant_rows}, "New debit did not consume its new allocation")
    consume = one([r for r in refusal_rows if sql_text(r).startswith("update finnor_os.provider_budget_grants set remaining=remaining-")], "new grant consumption")
    require(consume["values"] == [1, tenant, modal["grant_id"]], "Wrong grant consumption identity/quantity")
    success(consume, 1)
    modal_bucket = f"budget:{tenant}:modal:capability_submissions:{accepted_day}"
    modal_marker = f"budget-reservation:{tenant}:modal:capability_submissions:{accepted_day}:{expected_key}"
    allocation = one([r for r in refusal_rows if is_insert(r, "api_rate_limits") and r["values"][0] == modal_bucket], "new Modal daily allocation")
    require(allocation["values"] == [modal_bucket, accepted_day, 8], "Modal counter allocation differs")
    success(allocation, 1)
    marker_write = one([r for r in refusal_rows if is_insert(r, "api_rate_limits") and r["values"][0] == modal_marker], "new Modal marker")
    require(marker_write["values"] == [modal_marker, accepted_day, 1], "Marker is not one audit identity for the same debit")
    success(marker_write, 1)
    link_write = one([r for r in refusal_rows if is_insert(r, "provider_budget_dispatch_debits")], "transient dispatch/debit link")
    require(inserted_values(link_write, "provider_budget_dispatch_debits") == {"tenant_id": tenant, "attempt_id": denied_values["attempt_id"], "reservation_id": modal["id"]}, "Transient link owner differs")
    success(link_write, 1)
    aggregate = one([r for r in refusal_rows if sql_text(r).startswith("select count from finnor_os.api_rate_limits")
                     and r["values"] == [bucket, accepted_day]], "second Shinka quota read")
    require(integer(one(success(aggregate, 1), "Shinka used counter")["count"]) == 1, "Second budget was not exhausted by the earlier accepted run")
    rollback = one([r for r in refusal_rows if sql_text(r) == "rollback to savepoint provider_budget_dispatch"], "budget savepoint rollback")
    release = one([r for r in refusal_rows if sql_text(r) == "release savepoint provider_budget_dispatch"], "rolled-back savepoint release")
    require(sql_text(refusal_tx["end"]) == "rollback", "Parent checkpoint transaction did not roll back")
    ordering = [dispatch_writes["refusal"], allocation, grants, consume, modal_write, marker_write, link_write, aggregate, rollback, release, refusal_tx["end"]]
    require(all(a["ordinal"] < b["ordinal"] for a, b in zip(ordering, ordering[1:])), "First allocation/second refusal/rollback order is not established")
    require(not [r for r in refusal_rows if sql_text(r).startswith("update finnor_os.capability_runs set remote_state=")], "Refused checkpoint reached a phantom final update")
    for name in PROVIDER_TABLES:
        require(not any(modal["id"] in canonical(row) or denied_values["attempt_id"] in canonical(row)
                        or row.get("provider") == "modal" for row in final(name)), "Rolled-back Modal or refused dispatch survived")
    witness["refusal"].update({"allocation": allocation["ordinal"], "grantInsert": grants["ordinal"], "consume": consume["ordinal"],
                                "debitInsert": modal_write["ordinal"], "markerInsert": marker_write["ordinal"], "linkInsert": link_write["ordinal"],
                                "secondQuotaRead": aggregate["ordinal"], "savepointRollback": rollback["ordinal"], "savepointRelease": release["ordinal"]})
    settlement_queries = [r for r in journal if is_insert(r, "provider_budget_settlements")]
    require(len(settlement_queries) == 1 and settlement_queries[0]["phase"] == "seed", "Unexpected settlement or release work")
    success(settlement_queries[0], 1)
    scoped_deliveries = [r for r in final("job_delivery_attempts") if r["job_id"] in {c["jobId"] for c in cases.values()}]
    require(len(scoped_deliveries) == 2, "Delivery retry denominator differs")
    locks = [r for r in journal if "for update" in sql_text(r) or "for share" in sql_text(r) or "pg_advisory_xact_lock" in sql_text(r)]
    report = {"status": "PASS", "qualification": "CONTROLLED_ENGINE_HTTP_FIXTURE_REAL_SIGNED_ROUTE_QUEUE_AND_CHECKPOINT",
              "nativeOptimizerExecuted": False, "actualGuestExecution": False,
              "tenantId": tenant, "acceptedDay": accepted_day, "constantCapsSubmissions": caps,
              "signedAcceptedOffers": 2, "admittedProviderAttempts": len(final("provider_budget_dispatches")),
              "providerPosts": len([r for r in get("provider-journal") if r["method"] == "POST"]), "providerGets": 0,
              "refusedDispatchAdmissions": 1, "refusedRunProviderRequests": 0,
              "committedSubmissionDebits": len(final("provider_budget_reservations")), "settledSubmissionUnits": integer(debit["quantity"]),
              "unresolvedSubmissionUnits": 0, "releasedSubmissionUnits": 0, "freeGrantCapacity": integer(grant["remaining"]),
              "strandedNewCapacity": 0, "transientAllocatedModalCapacity": sum(integer(r["capacity"]) for r in grant_rows),
              "transientModalDebitUnitsRolledBack": integer(modal["quantity"]), "queueDeliveries": len(scoped_deliveries), "retries": 0,
              "settlementRows": len(final("provider_budget_settlements")), "settlementInsertQueries": len(settlement_queries),
              "observedModelAttempts": 0, "inputTokens": None, "outputTokens": None, "actualMoneyUsd": None,
              "unitNote": "Submission units only; counters and identity markers are not additive debits. No token or charge receipt is fabricated.",
              "queryWitness": witness, "queriesObserved": len(journal), "lockingStatementsObserved": len(locks),
              "lockingStatementClientElapsedMs": sum((instant(r["completedAt"]) - instant(r["startedAt"])).total_seconds() * 1000 for r in locks),
              "timingQualification": "Driver elapsed time includes execution/transport; it is not database CPU or isolated lock wait.",
              "sourceInventoryEntries": len(sources)}
    report["authentication"] = {"authServerUserRequests": auth["userRequests"],
                                "authServerSignatureRefusals": auth["signatureRefusals"],
                                "invalidCredentialApiRefusals": sum(r["status"] == 401 for r in auth["apiRequests"]),
                                "foreignPrincipalNotFound": sum(r["status"] == 404 for r in auth["apiRequests"])}
    ledger = [{"reservation_id": debit["id"], "attempt_id": committed["attempt_id"], "tenant_id": tenant,
               "run_id": debit["owner_id"], "owner_attempt_id": deliveries["seed"]["id"],
               "owner_attempt_kind": "job_delivery_attempt", "claim_token": deliveries["seed"]["claim_token"],
               "job_id": cases["seed"]["jobId"], "provider": "shinka", "grant_id": debit["grant_id"],
               "accepted_day": accepted_day, "cap_submissions": 1, "reserved_submissions": 1, "state": "settled",
               "provider_requests": 1, "provider_request_id": None, "provider_evidence_run_id": provider["acceptedRunId"],
               "input_tokens": None, "output_tokens": None, "money_usd": None, "qualification": "CONTROLLED_ENGINE_HTTP_FIXTURE"}]
    return report, ledger


def counterexamples(original, report):
    """Finite corrupted-evidence controls; no additional handler executions."""
    witness = report["queryWitness"]["refusal"]
    probes = []

    def drop(label):
        def mutation(data):
            journal = data["query-journal.json"]
            del journal[witness[label]]
            for index, row in enumerate(journal):
                row["ordinal"] = index
        return mutation

    probes += [("missing-first-allocation", drop("grantInsert")), ("missing-first-debit", drop("debitInsert")),
               ("missing-savepoint-rollback", drop("savepointRollback")), ("missing-parent-rollback", drop("end")),
               ("missing-current-claim-fence", drop("claimFence"))]

    def update_query(label, fn):
        return lambda data: fn(data["query-journal.json"][witness[label]])

    probes += [("changed-allocation-size", update_query("allocation", lambda q: q["values"].__setitem__(2, 9))),
               ("wrong-debit-owner", update_query("debitInsert", lambda q: q["result"]["rows"][0].__setitem__("owner_id", "wrong-owner"))),
               ("wrong-debit-day", update_query("debitInsert", lambda q: q["result"]["rows"][0].__setitem__("accepted_day", "2000-01-01"))),
               ("second-budget-not-exhausted", update_query("secondQuotaRead", lambda q: q["result"]["rows"][0].__setitem__("count", 0)))]

    def change_dispatch(data, field):
        query = data["query-journal.json"][witness["dispatchInsert"]]
        evidence = json.loads(query["values"][-1])
        if field == "claim":
            evidence["claimToken"] = "wrong-claim"
        else:
            evidence["requestedBudgets"][1]["cap"] = 2
        query["values"][-1] = json.dumps(evidence)

    probes += [("wrong-claim-binding", lambda d: change_dispatch(d, "claim")), ("changed-second-cap", lambda d: change_dispatch(d, "cap")),
               ("extra-refused-provider-send", lambda d: d["provider-journal.json"].append({"ordinal": 1, "phase": "refusal", "method": "POST", "path": "/controlled-shinka/accept"})),
               ("prior-consumption-released", lambda d: d["after-refusal/provider_budget_reservations.json"][0].__setitem__("state", "released")),
               ("deadline-rewritten", lambda d: d["after-refusal/capability_runs.json"][0].__setitem__("deadline_at", "2099-01-01T00:00:00Z")),
               ("changed-source-inventory", lambda d: d["sources-after.json"][0].__setitem__("sha256", "0" * 64))]
    results = []
    for name, mutate in probes:
        changed = copy.deepcopy(original)
        mutate(changed)
        try:
            audit(changed)
        except (ProofError, KeyError, TypeError, ValueError, IndexError) as error:
            results.append({"case": name, "detected": True, "reason": str(error)})
        else:
            raise ProofError("Independent auditor accepted counterexample: " + name)
    return results


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    require(args.directory.resolve() != args.output.resolve(), "Keep analysis separate from raw evidence")
    args.output.mkdir(parents=True, exist_ok=True)
    hashes = []
    try:
        data, hashes = load(args.directory)
        report, ledger = audit(data)
        report["counterexamples"] = counterexamples(data, report)
        report["inputHashes"] = hashes
        report["auditorSha256"] = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
        captured = one([r for r in data["sources-before.json"] if r["path"] == "verification/budget-ledger/reconcile-second-provider-refusal.py"], "runtime-captured auditor source")
        report["runtimeCapturedAuditorSha256"] = captured["sha256"]
        report["auditorMatchesRuntimeCapture"] = captured["sha256"] == report["auditorSha256"]
        report["auditorExecutionScope"] = "Offline analysis only; the handler run records but does not import or execute this Python file."
        with (args.output / "debit-ledger.csv").open("w", newline="") as stream:
            writer = csv.DictWriter(stream, fieldnames=list(ledger[0]))
            writer.writeheader()
            writer.writerows(ledger)
        (args.output / "reconciliation.json").write_text(json.dumps(report, indent=2) + "\n")
        print(json.dumps({"status": "PASS", "admittedProviderAttempts": report["admittedProviderAttempts"],
                          "refusedDispatchAdmissions": report["refusedDispatchAdmissions"], "providerPosts": report["providerPosts"],
                          "settledSubmissionUnits": report["settledSubmissionUnits"], "strandedNewCapacity": report["strandedNewCapacity"],
                          "counterexamplesDetected": len(report["counterexamples"])}))
        return 0
    except (ProofError, KeyError, TypeError, ValueError, IndexError, OSError) as error:
        (args.output / "reconciliation.json").write_text(json.dumps({"status": "FAIL", "error": str(error), "inputHashes": hashes,
            "auditorSha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest()}, indent=2) + "\n")
        print(json.dumps({"status": "FAIL", "error": str(error)}), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
