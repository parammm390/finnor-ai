#!/usr/bin/env python3
"""Independently rebuild one ledger from six real-handler evidence cuts.

This program imports no application or scenario-checker code. It reads raw table
exports, controlled provider journals and the separately reconciled debit CSVs.
It checks the raw identities/quantities again and then compares the independently
generated debit sets. It does not turn a custom adapter into a known wire send,
an old-day rehydration into a live send, or an absent charge into zero dollars.
"""
import argparse
import collections
import copy
import csv
import datetime as dt
import hashlib
import json
from pathlib import Path


TABLES = ["llm_usage_attempts", "llm_usage_settlements", "llm_calls", "llm_usage_daily",
          "llm_invocation_runs", "provider_budget_reservations", "provider_budget_dispatches",
          "provider_budget_dispatch_debits", "provider_budget_settlements", "provider_budget_grants",
          "provider_budget_opening_balances", "api_rate_limits", "capability_runs", "job_delivery_attempts", "jobs",
          "works", "work_planner_attempts"]
DEBIT_FIELDS = ["cohort", "unit", "debit_id", "tenant_id", "owner_kind", "owner_id", "owner_attempt_id", "owner_attempt_kind", "claim_token",
                "first_attempt_id", "accepted_day_utc", "logical_completion_day_utc", "cap", "cap_unit",
                "provider", "input_tokens", "output_tokens", "submissions", "state", "actual_money_usd",
                "actual_money_status", "grant_id", "attempt_links", "evidence_ids", "observation_boundary",
                "rehydrated_prior_cut"]
ATTEMPT_FIELDS = ["cohort", "attempt_kind", "attempt_id", "tenant_id", "owner_kind", "owner_id",
                  "owner_attempt_id", "owner_attempt_kind", "claim_token", "provider", "operation", "accepted_day_utc", "accepted_at",
                  "state", "reservation_ids", "evidence_ids", "observed_dispatches", "provider_reads",
                  "observation_boundary", "rehydrated_prior_cut"]
OBS_FIELDS = ["cohort", "ordinal", "observation_kind", "method", "received_at", "provider", "owner_id",
              "attempt_ids", "reservation_ids", "remote_id", "input_tokens", "output_tokens",
              "actual_money_usd", "qualification"]
GRANT_FIELDS = ["cohort", "tenant_id", "provider", "accepted_day_utc", "cap_submissions", "grant_id",
                "allocated_submissions", "bound_submissions", "free_submissions", "reclaimed_submissions"]
REFUSAL_FIELDS = ["cohort", "tenant_id", "run_id", "job_id", "claim_token", "attempt_id", "accepted_day_utc", "unit",
                  "first_provider", "first_cap", "refusing_provider", "refusing_cap", "refusing_used",
                  "rolled_back_grant_count", "rolled_back_allocation_submissions", "rolled_back_debit_submissions",
                  "rolled_back_unused_submissions", "durable_first_provider_debits", "provider_posts_for_refused_run",
                  "prior_settled_submission_debits", "query_backend_pid", "qualification"]
CAPACITY_TABLES = ["provider_budget_opening_balances", "provider_budget_dispatches", "provider_budget_reservations",
                   "provider_budget_dispatch_debits", "provider_budget_settlements", "provider_budget_grants", "api_rate_limits"]


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def unique(rows, key, label):
    result = {}
    for row in rows:
        ident = row[key] if isinstance(key, str) else tuple(row[k] for k in key)
        require(ident not in result, "DUPLICATE_" + label)
        result[ident] = row
    return result


def timestamp(value):
    return dt.datetime.fromisoformat(value.replace("Z", "+00:00"))


def day(value):
    return timestamp(value).astimezone(dt.timezone.utc).date().isoformat() if "T" in value else value


def number(value):
    return None if value is None or value == "" else int(value)


def bucket(row):
    return row["tenant_id"], row["provider"], row["metric"], day(row["accepted_day"])


class Inputs:
    def __init__(self):
        self.hashes = {}

    def read(self, path):
        path = Path(path).resolve()
        raw = path.read_bytes()
        self.hashes[str(path)] = hashlib.sha256(raw).hexdigest()
        return json.loads(raw)

    def csv(self, path):
        path = Path(path).resolve()
        raw = path.read_bytes()
        self.hashes[str(path)] = hashlib.sha256(raw).hexdigest()
        return list(csv.DictReader(raw.decode().splitlines()))


def cohorts(args, inputs):
    replay = Path(args.replay)
    signed = Path(args.signed)
    native = Path(args.native)
    rollover = Path(args.rollover)
    result = []
    for name, directory, raw in [("busy_trace", replay, None), ("signed_faults", signed, "raw"),
                                  ("native_shinka", native, "final")]:
        proof_path = directory / ("independent-reconciliation.json" if raw is None else "independent-reconciliation/result.json")
        proof = inputs.read(proof_path)
        require(proof["status"] == "PASS", "SCENARIO_AUDIT_NOT_PASSED:" + name)
        tables = inputs.read(directory / "database-exports.json") if raw is None else {
            table: inputs.read(directory / raw / (table + ".json"))
            for table in TABLES if (directory / raw / (table + ".json")).exists()}
        reference = inputs.csv(directory / ("debit-ledger.csv" if raw is None else "independent-reconciliation/debit-ledger.csv"))
        item = {"name": name, "tables": tables, "reference": reference, "proof": proof, "rehydrated": set()}
        if name == "busy_trace":
            item["models"] = inputs.read(directory / "model-provider-journal.json")
            item["http"] = inputs.read(directory / "provider-journal.json")
        elif name == "signed_faults":
            item["http"] = inputs.read(directory / "raw/provider-journal.json")
            cases = inputs.read(directory / "raw/cases.json")
            item["rehydrated"] = {row["runId"] for row in cases if row["id"] == "prior-UTC-day-rehydration-through-real-handler"}
        else:
            item["models"] = inputs.read(directory / "model-journal.json")
            item["rpc"] = inputs.read(directory / "protocol/modal-protocol-observed.json")["requests"]
        result.append(item)
    proof = inputs.read(rollover / "independent-reconciliation/reconciliation.json")
    require(proof["status"] == "PASS", "ROLLOVER_AUDIT_NOT_PASSED")
    reference = inputs.csv(rollover / "independent-reconciliation/debit-ledger.csv")
    for variant in ("normal", "settlement-fallback"):
        directory = rollover / "rollover-provider-evidence" / variant
        snapshots = inputs.read(directory / "snapshots.json")
        case = inputs.read(directory / "case.json")
        require(snapshots[-1]["stage"] == "after-resumed-nonurgent-completion", "WRONG_ROLLOVER_CUT")
        selected = [r for r in reference if r["scope"] == "llm-rollover-" + variant]
        result.append({"name": "rollover_" + variant, "tables": snapshots[-1]["tables"], "reference": selected,
                       "proof": proof, "rehydrated": set(), "model_http": inputs.read(directory / "provider-journal.json"), "case": case})
    directory = Path(args.second_refusal)
    proof = inputs.read(directory / "independent-reconciliation/reconciliation.json")
    require(proof["status"] == "PASS", "SECOND_PROVIDER_AUDIT_NOT_PASSED")
    stages = {stage: {table: inputs.read(directory / stage / (table + ".json"))
                      for table in TABLES + ["capability_run_events", "authority_states", "authority_decisions"]
                      if (directory / stage / (table + ".json")).exists()}
              for stage in ("before-seed", "after-seed", "after-refusal")}
    raw = {"stages": stages, "snapshots": {stage: inputs.read(directory / stage / "snapshot.json") for stage in stages}}
    for key, filename in (("cases", "run-cases.json"), ("queries", "query-journal.json"), ("provider", "provider-journal.json"),
                          ("environment", "environment.json"), ("roles", "role-evidence.json"),
                          ("database", "database-environment.json"), ("runner", "runner-result.json")):
        raw[key] = inputs.read(directory / filename)
    result.append({"name": "second_provider_refusal", "tables": stages["after-refusal"], "proof": proof, "rehydrated": set(),
                   "reference": inputs.csv(directory / "independent-reconciliation/debit-ledger.csv"), "second_refusal": raw})
    return result


def reconcile_second_refusal(cohort):
    """Reconstruct the rolled-back allocation from driver results, not test assertions."""
    raw = cohort["second_refusal"]
    stages, cases, environment = raw["stages"], raw["cases"], raw["environment"]
    tenant = environment["tenant"]
    require(raw["runner"]["status"] == "PASS" and raw["runner"]["sourceStable"], "SECOND_REFUSAL_SOURCE_NOT_STABLE")
    require(environment["authDevBypassAtClose"] == "0" and environment["disjointGrants"]
            and environment["constantCaps"] == {"shinka": 1, "modal": 8}, "SECOND_REFUSAL_POLICY_MISMATCH")
    for snapshot in raw["snapshots"].values():
        require(snapshot["tenant"] == tenant and snapshot["caps"] == environment["constantCaps"], "SECOND_REFUSAL_CAP_CHANGED")
    roles = unique(raw["database"]["roles"], "rolname", "SECOND_REFUSAL_ROLE")
    for role in ("finnor_app", "finnor_worker"):
        require(role in roles and not roles[role]["rolsuper"] and not roles[role]["rolbypassrls"], "SECOND_REFUSAL_PRIVILEGED_ROLE")
    require({r["role"] for r in raw["roles"]} == {"finnor_app", "finnor_worker"}, "SECOND_REFUSAL_RUNTIME_ROLE_MISSING")
    for table in CAPACITY_TABLES:
        require(not stages["before-seed"][table], "SECOND_REFUSAL_PRIOR_CAPACITY_NOT_EMPTY")
        require(stages["after-seed"][table] == stages["after-refusal"][table], "SECOND_REFUSAL_CHANGED_DURABLE_CAPACITY:" + table)
    for stage in stages.values():
        require(not stage["llm_usage_attempts"] and not stage["llm_calls"], "SECOND_REFUSAL_UNCOUNTED_MODEL_CALL")
    final = stages["after-refusal"]
    seed_debits = stages["after-seed"]["provider_budget_reservations"]
    require(len(seed_debits) == 1 and seed_debits[0]["provider"] == "shinka" and seed_debits[0]["state"] == "settled"
            and number(seed_debits[0]["quantity"]) == number(seed_debits[0]["cap"]) == 1, "SECOND_REFUSAL_SEED_DEBIT_MISMATCH")
    runs = unique(final["capability_runs"], "id", "SECOND_REFUSAL_RUN")
    jobs = unique(final["jobs"], "id", "SECOND_REFUSAL_JOB")
    deliveries = unique(final["job_delivery_attempts"], "claim_token", "SECOND_REFUSAL_CLAIM")
    for label in ("seed", "refusal"):
        case = cases[label]; run = runs[case["runId"]]
        expected = "SUCCEEDED" if label == "seed" else "FAILED"
        require(case["intake"]["status"] == 202 and case["readback"]["body"]["run"]["status"] == expected
                and run["status"] == expected, "SECOND_REFUSAL_HANDLER_OUTCOME")
        require(run["tenant_id"] == tenant and run["job_id"] == case["jobId"] and run["request_digest"] == case["requestDigest"]
                and run["authority_decision_id"] == case["originalAuthorityDecisionId"]
                and timestamp(run["deadline_at"]) == timestamp(case["originalDeadline"]), "SECOND_REFUSAL_RUN_BINDING_CHANGED")
        require(jobs[case["jobId"]]["tenant_id"] == tenant and jobs[case["jobId"]]["payload"]["runId"] == case["runId"], "SECOND_REFUSAL_JOB_BINDING")
        claims = [d for d in deliveries.values() if d["job_id"] == case["jobId"]]
        require(len(claims) == 1 and claims[0]["tenant_id"] == tenant, "SECOND_REFUSAL_RETRY_OR_CLAIM_MISMATCH")
        require(timestamp(case["worker"]["completedAt"]) <= timestamp(case["originalDeadline"]), "SECOND_REFUSAL_ORIGINAL_DEADLINE_MISSED")
    require(cases["refusal"]["readback"]["body"]["run"]["failureCode"] == "PROVIDER_DAILY_SUBMISSION_LIMIT", "SECOND_REFUSAL_REASON_MISMATCH")
    wires = raw["provider"]
    require(len(wires) == 1, "SECOND_REFUSAL_EXTRA_PROVIDER_SEND")
    wire, seed = wires[0], cases["seed"]
    require(wire["method"] == "POST" and wire["path"] == "/controlled-shinka/accept" and wire["response"]["status"] == 200
            and wire["body"]["runId"] == wire["response"]["body"]["optimizerRunId"] == seed["runId"]
            and wire["body"]["requestDigest"] == wire["response"]["body"]["requestDigest"] == seed["requestDigest"]
            and wire["response"]["body"]["accepted"] is True, "SECOND_REFUSAL_PROVIDER_ACCEPTANCE_MISMATCH")
    require(timestamp(wire["at"]) <= timestamp(seed["originalDeadline"]), "SECOND_REFUSAL_SEED_POST_AFTER_DEADLINE")
    queries = raw["queries"]
    unique(queries, "ordinal", "SECOND_REFUSAL_QUERY")
    refused = [q for q in queries if q["phase"] == "refusal"]
    sql = lambda q: " ".join(q["query"].split()).lower()

    def one(predicate, reason):
        found = [q for q in refused if predicate(q)]
        require(len(found) == 1, reason)
        row = found[0]
        require(row["completedAt"] is not None and row["error"] is None and row["databaseUser"] == "finnor_worker", "SECOND_REFUSAL_QUERY_NOT_WITNESSED")
        return row

    dispatch = one(lambda q: sql(q).startswith("insert into finnor_os.provider_budget_dispatches "), "SECOND_REFUSAL_DISPATCH_INSERT_MISSING")
    debit = one(lambda q: sql(q).startswith("insert into finnor_os.provider_budget_reservations "), "SECOND_REFUSAL_FIRST_DEBIT_MISSING")
    require(dispatch["result"]["rowCount"] == debit["result"]["rowCount"] == 1 and len(debit["result"]["rows"]) == 1, "SECOND_REFUSAL_FIRST_WRITE_NOT_EXECUTED")
    reservation = debit["result"]["rows"][0]
    require(reservation["provider"] == "modal" and reservation["tenant_id"] == tenant
            and reservation["owner_id"] == cases["refusal"]["runId"] and reservation["owner_kind"] == "capability_run"
            and reservation["unit"] == "submissions" and reservation["metric"] == "capability_submissions"
            and number(reservation["cap"]) == 8 and number(reservation["quantity"]) == 1
            and reservation["state"] == "reserved" and not reservation["legacy_adopted"], "SECOND_REFUSAL_FIRST_DEBIT_IDENTITY")
    values = dispatch["values"]
    require(values[0] == tenant and values[1] == reservation["first_attempt_id"] and values[2] == "capability_run"
            and values[3] == reservation["owner_id"] and values[4] is None and values[6] == "modal"
            and values[8] == cases["refusal"]["requestDigest"]
            and dispatch["result"]["rows"][0]["attempt_id"] == values[1], "SECOND_REFUSAL_DISPATCH_BINDING")
    accepted_day = day(reservation["accepted_day"])
    require(day(values[5]) == accepted_day == day(seed_debits[0]["accepted_day"]), "SECOND_REFUSAL_DAY_MISMATCH")
    evidence = json.loads(values[-1]); budgets = evidence["requestedBudgets"]
    require([b["provider"] for b in budgets] == ["modal", "shinka"] and [b["cap"] for b in budgets] == [8, 1]
            and all(b["metric"] == "capability_submissions" and b["unit"] == "submissions" and b["quantity"] == 1 for b in budgets), "SECOND_REFUSAL_ORDER_OR_CAP_MISMATCH")
    claim = deliveries[evidence["claimToken"]]
    require(claim["job_id"] == evidence["jobId"] == cases["refusal"]["jobId"] and claim["tenant_id"] == tenant
            and number(claim["claim_fence"]) == number(evidence["claimFence"])
            and evidence["workerId"] == claim["worker_id"]
            and evidence["runId"] == cases["refusal"]["runId"], "SECOND_REFUSAL_CLAIM_FENCE_MISMATCH")
    refused_run = cases["refusal"]["runId"]
    operation = "modal:controlled-child:" + refused_run + ":create"
    require(values[7] == operation and values[1] == refused_run + ":" + claim["claim_token"] + ":" + operation
            and budgets[0]["reservationKey"] == reservation["reservation_key"] == refused_run + ":controlled-child:" + refused_run
            and budgets[1]["reservationKey"] == refused_run, "SECOND_REFUSAL_EXACT_ATTEMPT_MISMATCH")
    for case in cases.values():
        original_acceptance = timestamp(case["originalDeadline"]) - dt.timedelta(milliseconds=case["input"]["timeoutMs"])
        require(original_acceptance.astimezone(dt.timezone.utc).date().isoformat() == case["acceptedDay"] == accepted_day,
                "SECOND_REFUSAL_ORIGINAL_DAY_MISMATCH")
    modal_key = f"budget:{tenant}:modal:capability_submissions:{accepted_day}"
    shinka_key = f"budget:{tenant}:shinka:capability_submissions:{accepted_day}"
    allocation = one(lambda q: sql(q).startswith("insert into finnor_os.api_rate_limits(") and q["values"][0] == modal_key, "SECOND_REFUSAL_COUNTER_ALLOCATION_MISSING")
    grants = one(lambda q: sql(q).startswith("insert into finnor_os.provider_budget_grants("), "SECOND_REFUSAL_GRANTS_MISSING")
    created = json.loads(grants["values"][-1])
    require(grants["values"][:6] == [tenant, "modal", "capability_submissions", "submissions", accepted_day, 8]
            and grants["result"]["rowCount"] == len(created) == 8 and len({g["id"] for g in created}) == 8
            and all(number(g["capacity"]) == number(g["remaining"]) == 1 for g in created), "SECOND_REFUSAL_GRANT_ALLOCATION_MISMATCH")
    allocated = sum(number(g["capacity"]) for g in created)
    require(allocation["result"]["rowCount"] == 1 and number(allocation["values"][2]) == allocated, "SECOND_REFUSAL_COUNTER_QUANTITY_MISMATCH")
    consume = one(lambda q: sql(q).startswith("update finnor_os.provider_budget_grants set remaining=remaining-"), "SECOND_REFUSAL_GRANT_CONSUMPTION_MISSING")
    require(consume["result"]["rowCount"] == 1 and consume["values"] == [1, tenant, reservation["grant_id"]]
            and reservation["grant_id"] in {g["id"] for g in created}, "SECOND_REFUSAL_GRANT_BINDING_MISMATCH")
    marker_key = f"budget-reservation:{tenant}:modal:capability_submissions:{accepted_day}:{reservation['reservation_key']}"
    marker = one(lambda q: sql(q).startswith("insert into finnor_os.api_rate_limits(") and q["values"][0] == marker_key, "SECOND_REFUSAL_MARKER_MISSING")
    link = one(lambda q: sql(q).startswith("insert into finnor_os.provider_budget_dispatch_debits("), "SECOND_REFUSAL_DEBIT_LINK_MISSING")
    require(marker["result"]["rowCount"] == link["result"]["rowCount"] == 1 and number(marker["values"][2]) == 1
            and link["values"] == [tenant, values[1], reservation["id"]], "SECOND_REFUSAL_MARKER_OR_LINK_MISMATCH")
    second = one(lambda q: sql(q).startswith("select count from finnor_os.api_rate_limits ") and q["values"][0] == shinka_key, "SECOND_REFUSAL_EXHAUSTION_READ_MISSING")
    require(second["result"]["rowCount"] == 1 and number(second["result"]["rows"][0]["count"]) == 1, "SECOND_REFUSAL_EXHAUSTION_NOT_WITNESSED")
    savepoint = one(lambda q: sql(q) == "savepoint provider_budget_dispatch", "SECOND_REFUSAL_SAVEPOINT_MISSING")
    rollback = one(lambda q: sql(q) == "rollback to savepoint provider_budget_dispatch", "SECOND_REFUSAL_ROLLBACK_MISSING")
    release = one(lambda q: sql(q) == "release savepoint provider_budget_dispatch", "SECOND_REFUSAL_RELEASE_MISSING")
    ordered = [savepoint, dispatch, allocation, grants, consume, debit, marker, link, second, rollback, release]
    require([q["ordinal"] for q in ordered] == sorted({q["ordinal"] for q in ordered})
            and len({q["backendPid"] for q in ordered}) == 1, "SECOND_REFUSAL_TRANSACTION_ORDER_MISMATCH")
    connection = sorted((q for q in refused if q["backendPid"] == dispatch["backendPid"]), key=lambda q: q["ordinal"])
    begins = [q for q in connection if sql(q).split()[0] == "begin" and q["ordinal"] < savepoint["ordinal"]]
    require(begins, "SECOND_REFUSAL_ENCLOSING_BEGIN_MISSING")
    begin = begins[-1]
    endings = [q for q in connection if q["ordinal"] > begin["ordinal"]
               and (sql(q).split()[0] in ("begin", "commit", "end") or sql(q) == "rollback")]
    require(endings and sql(endings[0]) == "rollback" and endings[0]["ordinal"] > release["ordinal"]
            and begin["error"] is None and endings[0]["error"] is None
            and begin["databaseUser"] == endings[0]["databaseUser"] == "finnor_worker", "SECOND_REFUSAL_OUTER_ABORT_MISSING")
    return {"cohort": cohort["name"], "tenant_id": tenant, "run_id": cases["refusal"]["runId"], "job_id": cases["refusal"]["jobId"],
            "claim_token": evidence["claimToken"], "attempt_id": values[1], "accepted_day_utc": accepted_day, "unit": "submissions",
            "first_provider": "modal", "first_cap": 8, "refusing_provider": "shinka", "refusing_cap": 1, "refusing_used": 1,
            "rolled_back_grant_count": len(created), "rolled_back_allocation_submissions": allocated, "rolled_back_debit_submissions": 1,
            "rolled_back_unused_submissions": allocated - 1, "durable_first_provider_debits": 0, "provider_posts_for_refused_run": 0,
            "prior_settled_submission_debits": 1, "query_backend_pid": dispatch["backendPid"],
            "qualification": "Refused before dispatch admission; actual first-budget writes rolled back. Final deadline CAS was not reached on refusal."}


def reconcile_one(cohort):
    name, tables = cohort["name"], cohort["tables"]
    debits, attempts, observations, grants_out = [], [], [], []
    refusals = [reconcile_second_refusal(cohort)] if "second_refusal" in cohort else []
    models = unique(tables.get("llm_usage_attempts", []), "id", "MODEL_ATTEMPT")
    model_evidence = collections.defaultdict(list)
    for row in unique(tables.get("llm_usage_settlements", []), ("tenant_id", "attempt_id", "evidence_key"), "MODEL_EVIDENCE").values():
        require(row["attempt_id"] in models, "ORPHAN_MODEL_EVIDENCE")
        require(row["tenant_id"] == models[row["attempt_id"]]["tenant_id"], "MODEL_EVIDENCE_TENANT_MISMATCH")
        model_evidence[row["attempt_id"]].append(row)
    logical = unique(tables.get("llm_calls", []), "id", "LOGICAL_CALL")
    invocations = unique(tables.get("llm_invocation_runs", []), "id", "INVOCATION_RUN")
    works = unique(tables.get("works", []), "id", "WORK")
    planners = unique(tables.get("work_planner_attempts", []), "id", "WORK_PLANNER_ATTEMPT")
    runs = unique(tables.get("capability_runs", []), "id", "CAPABILITY_RUN")
    jobs = unique(tables.get("jobs", []), "id", "JOB")
    deliveries = unique(tables.get("job_delivery_attempts", []), "claim_token", "DELIVERY_CLAIM")

    def run_owner(run_id, tenant_id, claim, evidence=None):
        owner, delivery = runs[run_id], deliveries[claim]
        job = jobs[owner["job_id"]]
        require(owner["tenant_id"] == delivery["tenant_id"] == job["tenant_id"] == tenant_id, "RUN_OWNER_TENANT_MISMATCH")
        require(job["payload"]["runId"] == run_id and delivery["job_id"] == owner["job_id"], "RUN_JOB_CLAIM_MISMATCH")
        if evidence:
            require(evidence["jobId"] == job["id"] and evidence["runId"] == run_id
                    and number(evidence["claimFence"]) == number(delivery["claim_fence"]), "DISPATCH_CLAIM_FENCE_MISMATCH")
    for row in models.values():
        require(row["work_id"] or row["run_id"], "OWNER_MISSING")
        if row["work_id"]:
            owner, planner = works[row["work_id"]], planners[row["owner_attempt_id"]]
            require(owner["tenant_id"] == planner["tenant_id"] == row["tenant_id"]
                    and planner["work_id"] == row["work_id"], "MODEL_WORK_ATTEMPT_BINDING_MISMATCH")
        elif not row["invocation_run_id"]:
            run_owner(row["run_id"], row["tenant_id"], row["owner_attempt_id"])
        require(day(row["accepted_at"]) == day(row["accepted_day"]), "MODEL_ACCEPTED_DAY_MISMATCH")
        evidence = model_evidence[row["id"]]
        require(evidence, "MODEL_EVIDENCE_MISSING")
        for quantity in ("input_tokens", "output_tokens"):
            values = {number(e[quantity]) for e in evidence if e[quantity] is not None}
            require(len(values) <= 1 and (not values or number(row[quantity]) in values), "MODEL_KNOWN_USAGE_CONFLICT")
        # This fixture has no actual model charge receipt. Empty means unknown.
        require(row["money_usd"] is None and all(e["money_usd"] is None for e in evidence), "INVENTED_MODEL_CHARGE")
        if row["invocation_run_id"]:
            owner = invocations[row["invocation_run_id"]]
            require(owner["tenant_id"] == row["tenant_id"] and owner["id"] == row["run_id"] == row["call_id"], "INVOCATION_OWNER_MISMATCH")
            require(number(owner["applicable_token_cap"]) == number(row["applicable_token_cap"]), "INVOCATION_CAP_MISMATCH")
        completion = logical.get(row["call_id"])
        require(completion and completion["status"] == "completed"
                and completion["detail"].get("accountingAttemptId") == row["id"], "LOGICAL_SELECTION_MISMATCH")
        require(all(number(completion[q]) == number(row[q]) for q in ("input_tokens", "output_tokens")), "LOGICAL_USAGE_MISMATCH")
        owner_kind = "work" if row["work_id"] else "invocation_run" if row["invocation_run_id"] else "capability_run"
        owner_attempt_kind = "work_planner_attempt" if row["work_id"] else "job_delivery_claim_token" if row["owner_attempt_id"] else "none"
        claim_token = row["owner_attempt_id"] if owner_attempt_kind == "job_delivery_claim_token" else None
        ids = ";".join(sorted(e["evidence_key"] for e in evidence))
        debits.append({"cohort": name, "unit": "tokens", "debit_id": row["id"], "tenant_id": row["tenant_id"],
                       "owner_kind": owner_kind, "owner_id": row["work_id"] or row["run_id"], "owner_attempt_id": row["owner_attempt_id"],
                       "owner_attempt_kind": owner_attempt_kind, "claim_token": claim_token,
                       "first_attempt_id": row["id"], "accepted_day_utc": day(row["accepted_day"]),
                       "logical_completion_day_utc": day(completion["created_at"]), "cap": number(row["applicable_token_cap"]),
                       "cap_unit": "completed_tokens", "provider": row["provider"], "input_tokens": number(row["input_tokens"]),
                       "output_tokens": number(row["output_tokens"]), "submissions": None, "state": row["disposition"],
                       "actual_money_usd": None, "actual_money_status": "UNKNOWN", "grant_id": None, "attempt_links": 1,
                       "evidence_ids": ids, "observation_boundary": row["boundary"], "rehydrated_prior_cut": False})
        attempts.append({"cohort": name, "attempt_kind": "model", "attempt_id": row["id"], "tenant_id": row["tenant_id"],
                         "owner_kind": owner_kind, "owner_id": row["work_id"] or row["run_id"], "owner_attempt_id": row["owner_attempt_id"],
                         "owner_attempt_kind": owner_attempt_kind, "claim_token": claim_token,
                         "provider": row["provider"], "operation": row["purpose"], "accepted_day_utc": day(row["accepted_day"]),
                         "accepted_at": row["accepted_at"], "state": row["disposition"], "reservation_ids": row["id"],
                         "evidence_ids": ids, "observed_dispatches": 0, "provider_reads": 0,
                         "observation_boundary": row["boundary"], "rehydrated_prior_cut": False})
    reservations = unique(tables.get("provider_budget_reservations", []), "id", "SUBMISSION_DEBIT")
    dispatches = unique(tables.get("provider_budget_dispatches", []), "attempt_id", "PROVIDER_ATTEMPT")
    edges = unique(tables.get("provider_budget_dispatch_debits", []), ("attempt_id", "reservation_id"), "ATTEMPT_DEBIT_LINK")
    by_attempt, by_debit, provider_evidence = collections.defaultdict(list), collections.defaultdict(list), collections.defaultdict(list)
    for link in edges.values():
        require(link["attempt_id"] in dispatches and link["reservation_id"] in reservations, "ORPHAN_DISPATCH_DEBIT")
        dispatch, debit = dispatches[link["attempt_id"]], reservations[link["reservation_id"]]
        require(link["tenant_id"] == dispatch["tenant_id"] == debit["tenant_id"] and dispatch["owner_id"] == debit["owner_id"], "DISPATCH_OWNER_MISMATCH")
        require(dispatch["owner_kind"] == debit["owner_kind"] == "capability_run"
                and dispatch["work_id"] is None and debit["work_id"] is None, "PROVIDER_OWNER_SHAPE_MISMATCH")
        by_attempt[link["attempt_id"]].append(debit)
        by_debit[link["reservation_id"]].append(dispatch)
    for row in unique(tables.get("provider_budget_settlements", []), ("tenant_id", "evidence_key"), "PROVIDER_EVIDENCE").values():
        require(row["attempt_id"] in dispatches, "ORPHAN_PROVIDER_EVIDENCE")
        require(row["tenant_id"] == dispatches[row["attempt_id"]]["tenant_id"], "PROVIDER_SETTLEMENT_TENANT_MISMATCH")
        require(row["evidence"].get("actualMoney") is None, "INVENTED_PROVIDER_CHARGE")
        require(set(row["reservation_ids"]) <= {d["id"] for d in by_attempt[row["attempt_id"]]}, "EVIDENCE_DEBIT_LINK_MISMATCH")
        provider_evidence[row["attempt_id"]].append(row)
    for row in dispatches.values():
        if row["owner_id"] not in cohort["rehydrated"]:
            run_owner(row["owner_id"], row["tenant_id"], row["evidence"]["claimToken"], row["evidence"])
        else:
            require(runs[row["owner_id"]]["tenant_id"] == row["tenant_id"], "REHYDRATED_RUN_TENANT_MISMATCH")
        linked = by_attempt[row["attempt_id"]]
        require(linked, "UNFUNDED_PROVIDER_ATTEMPT")
        requested = row["evidence"]["requestedBudgets"]
        require(len(requested) == len(linked), "ATOMIC_BUDGET_COVERAGE_MISMATCH")
        for budget in requested:
            match = [d for d in linked if d["provider"] == budget["provider"] and d["metric"] == budget["metric"]
                     and d["reservation_key"] == budget["reservationKey"]]
            require(len(match) == 1 and number(match[0]["quantity"]) == budget["quantity"] and budget["unit"] == "submissions", "BUDGET_LINK_QUANTITY_MISMATCH")
        is_old = row["owner_id"] in cohort["rehydrated"]
        claim_token = row["evidence"].get("claimToken")
        delivery_id = deliveries[claim_token]["id"] if claim_token else None
        boundary = ("CONTROLLED_ENGINE_HTTP_FIXTURE" if "second_refusal" in cohort else
                    "REHYDRATED_PRIOR_DAY_JOURNAL" if is_old else "NATIVE_SHINKA_ENGINE" if row["provider"] == "shinka" else
                    "OFFICIAL_MODAL_SDK_LOOPBACK_GRPC" if row["provider"] == "modal" else "NATIVE_HTTP")
        attempts.append({"cohort": name, "attempt_kind": "provider_operation", "attempt_id": row["attempt_id"], "tenant_id": row["tenant_id"],
                         "owner_kind": row["owner_kind"], "owner_id": row["owner_id"], "owner_attempt_id": delivery_id,
                         "owner_attempt_kind": "job_delivery_attempt" if delivery_id else "unknown_rehydrated_original",
                         "claim_token": claim_token,
                         "provider": row["provider"], "operation": row["operation"], "accepted_day_utc": day(row["accepted_day"]),
                         "accepted_at": row["created_at"], "state": row["state"], "reservation_ids": ";".join(sorted(d["id"] for d in linked)),
                         "evidence_ids": ";".join(sorted(e["evidence_key"] for e in provider_evidence[row["attempt_id"]])),
                         "observed_dispatches": 0, "provider_reads": 0, "observation_boundary": boundary, "rehydrated_prior_cut": is_old})
    for row in reservations.values():
        require(row["unit"] == "submissions" and number(row["quantity"]) > 0, "INVALID_SUBMISSION_UNIT")
        first = dispatches[row["first_attempt_id"]]
        require(first in by_debit[row["id"]] and day(first["accepted_day"]) == day(row["accepted_day"]), "FIRST_ATTEMPT_DAY_MISMATCH")
        first_budget = [b for b in first["evidence"]["requestedBudgets"] if b["provider"] == row["provider"] and b["reservationKey"] == row["reservation_key"]]
        require(len(first_budget) == 1 and first_budget[0]["cap"] == number(row["cap"]), "APPLICABLE_CAP_MISMATCH")
        evidence = [e for a in by_debit[row["id"]] for e in provider_evidence[a["attempt_id"]] if row["id"] in e["reservation_ids"]]
        if row["state"] == "settled":
            require(any(e["disposition"] == "accepted"
                        and e["evidence"].get("provider", dispatches[e["attempt_id"]]["provider"]) == row["provider"]
                        for e in evidence), "DEBIT_SETTLED_BY_WRONG_PROVIDER")
        require(row["state"] in ("reserved", "settled"), "UNEXPECTED_RELEASE_IN_THIS_FIXTURE")
        claim_token = first["evidence"].get("claimToken")
        delivery_id = deliveries[claim_token]["id"] if claim_token else None
        debits.append({"cohort": name, "unit": "submissions", "debit_id": row["id"], "tenant_id": row["tenant_id"],
                       "owner_kind": row["owner_kind"], "owner_id": row["owner_id"], "owner_attempt_id": delivery_id,
                       "owner_attempt_kind": "job_delivery_attempt" if delivery_id else "unknown_rehydrated_original",
                       "claim_token": claim_token,
                       "first_attempt_id": row["first_attempt_id"], "accepted_day_utc": day(row["accepted_day"]),
                       "logical_completion_day_utc": None, "cap": number(row["cap"]), "cap_unit": "submissions",
                       "provider": row["provider"], "input_tokens": None, "output_tokens": None, "submissions": number(row["quantity"]),
                       "state": row["state"], "actual_money_usd": None, "actual_money_status": "UNKNOWN", "grant_id": row["grant_id"],
                       "attempt_links": len(by_debit[row["id"]]), "evidence_ids": ";".join(sorted({e["evidence_key"] for e in evidence})),
                       "observation_boundary": "SUBMISSION_QUOTA_DEBIT", "rehydrated_prior_cut": row["owner_id"] in cohort["rehydrated"]})
    attempt_map = unique(attempts, "attempt_id", "COMBINED_ATTEMPT")

    def observe(kind, wire, linked, provider, remote=None, input_tokens=None, output_tokens=None, qualification=""):
        is_dispatch = kind in ("model_adapter_callback", "native_model_http_post", "provider_http_post", "modal_budgeted_rpc", "controlled_provider_http_post")
        is_read = kind in ("provider_http_read", "native_model_usage_read")
        for a in linked:
            a["observed_dispatches"] += int(is_dispatch)
            a["provider_reads"] += int(is_read)
        observations.append({"cohort": name, "ordinal": wire.get("ordinal", len(observations)), "observation_kind": kind,
                             "method": wire.get("method", "ADAPTER_CALLBACK"), "received_at": wire.get("receivedAt", wire.get("at", wire.get("acceptedAt"))),
                             "provider": provider, "owner_id": ";".join(sorted({a["owner_id"] for a in linked})),
                             "attempt_ids": ";".join(sorted(a["attempt_id"] for a in linked)),
                             "reservation_ids": ";".join(sorted({rid for a in linked for rid in a["reservation_ids"].split(";")})),
                             "remote_id": remote, "input_tokens": input_tokens, "output_tokens": output_tokens,
                             "actual_money_usd": None, "qualification": qualification})

    for wire in cohort.get("models", []):
        match = [row for row in models.values() if row["tenant_id"] == wire["tenantId"] and row["trace_id"] == wire["traceId"]]
        require(len(match) == 1, "CUSTOM_MODEL_OBSERVATION_IDENTITY")
        row = match[0]
        require(row["boundary"] == "CUSTOM_ADAPTER_DELIVERY_UNKNOWN", "CUSTOM_BOUNDARY_MISREPORTED")
        require(all(number(row[q]) == number(wire[k]) for q, k in (("input_tokens", "inputTokens"), ("output_tokens", "outputTokens"))), "CUSTOM_USAGE_MISMATCH")
        require(wire["moneyUsd"] is None, "CUSTOM_CHARGE_NOT_UNKNOWN")
        if "requestId" in wire:
            require(row["provider_request_id"] == wire["requestId"], "CUSTOM_REQUEST_ID_MISMATCH")
        else:
            require(row["run_id"] == wire["harnessRunId"], "CUSTOM_RUN_BINDING_MISMATCH")
        observe("model_adapter_callback", wire, [attempt_map[row["id"]]], row["provider"], wire.get("requestId"),
                wire["inputTokens"], wire["outputTokens"], "Adapter callback observed; hidden wire deliveries/retries unknown")
    for wire in cohort.get("model_http", []):
        remote = wire.get("providerRequestId") or wire["responseBody"]["request_id"]
        match = [row for row in models.values() if row["provider_request_id"] == remote]
        require(len(match) == 1, "MODEL_HTTP_IDENTITY_MISMATCH")
        row = match[0]
        require(row["boundary"] == "NATIVE_TRANSPORT", "NATIVE_MODEL_BOUNDARY_MISREPORTED")
        usage = wire["responseBody"]["usage"]
        for column, key in (("input_tokens", "prompt_tokens"), ("output_tokens", "completion_tokens")):
            require(usage[key] is None or number(row[column]) == usage[key], "MODEL_HTTP_USAGE_MISMATCH")
        kind = "native_model_http_post" if wire["method"] == "POST" else "native_model_usage_read"
        observe(kind, wire, [attempt_map[row["id"]]], row["provider"], remote, usage["prompt_tokens"], usage["completion_tokens"],
                "Controlled HTTP provider; prior accepted day is an explicit clock fixture")
    for wire in cohort.get("http", []):
        match = [row for row in dispatches.values() if row["owner_id"] == wire["ownerRunId"] and row["provider"] == "parallel"]
        require(len(match) == 1, "PROVIDER_HTTP_IDENTITY_MISMATCH")
        row = match[0]
        remote = wire.get("acceptedRemoteId", wire.get("remoteId"))
        known_remote_ids = [e["evidence"]["providerRequestId"] for e in provider_evidence[row["attempt_id"]]
                            if e["evidence"].get("providerRequestId") is not None]
        require(remote and known_remote_ids and all(ident == remote for ident in known_remote_ids), "HTTP_REMOTE_ID_NOT_SETTLED_FOR_THIS_ATTEMPT")
        require(wire["path"] in ("/v1/tasks/runs", "/v1/tasks/runs/" + remote,
                                  "/v1/tasks/runs/" + remote + "/result"), "HTTP_PATH_REMOTE_ID_MISMATCH")
        if wire["method"] == "POST":
            require(row["owner_id"] not in cohort["rehydrated"], "REHYDRATED_ROW_HAS_LIVE_POST")
            require(any(e["evidence"].get("providerRequestId") == remote for e in provider_evidence[row["attempt_id"]]), "ACCEPTED_HTTP_WITHOUT_MATCHED_EVIDENCE")
        observe("provider_http_post" if wire["method"] == "POST" else "provider_http_read", wire,
                [attempt_map[row["attempt_id"]]], "parallel", remote,
                qualification="Controlled HTTP request observed; GET response content is not in this request journal")
    for wire in cohort.get("second_refusal", {}).get("provider", []):
        owner = wire["body"]["runId"]
        matched = [row for row in dispatches.values() if row["owner_id"] == owner and row["provider"] == "shinka"]
        require(len(matched) == 1, "CONTROLLED_PROVIDER_ATTEMPT_MISMATCH")
        row = matched[0]
        accepted = [e for e in provider_evidence[row["attempt_id"]] if e["disposition"] == "accepted"]
        require(accepted and all(e["evidence"]["providerState"]["optimizerRunId"] == owner
                and e["evidence"]["requestDigest"] == wire["response"]["body"]["requestDigest"]
                and e["evidence"]["providerRequestId"] is None for e in accepted), "CONTROLLED_ACCEPTANCE_EVIDENCE_MISMATCH")
        observe("controlled_provider_http_post", wire, [attempt_map[row["attempt_id"]]], "shinka",
                qualification="Controlled optimizer adapter accepted owner/digest over loopback HTTP; no native optimizer execution or provider request ID")
    sandboxes = {}
    for wire in cohort.get("rpc", []):
        if wire["method"] == "SandboxCreateV2":
            physical = wire["request"]["definition"]["name"].removeprefix("finnor-")
            require(wire["acceptedSandboxId"] == wire["sandboxId"], "MODAL_CREATE_ACCEPTED_ID_MISMATCH")
            require(wire["acceptedSandboxId"] not in sandboxes, "DUPLICATE_MODAL_CREATE")
            sandboxes[wire["acceptedSandboxId"]] = physical
    for wire in cohort.get("rpc", []):
        physical = sandboxes.get(wire.get("sandboxId"))
        kind = "modal_control_rpc"
        linked = []
        if wire["method"] in ("SandboxCreateV2", "SandboxStdinWriteV2"):
            operation = "modal:" + str(physical) + (":create" if wire["method"] == "SandboxCreateV2" else ":stdin")
            match = [row for row in dispatches.values() if row["provider"] == "modal" and row["operation"] == operation]
            require(len(match) == 1, "MODAL_RPC_WITHOUT_EXACT_DISPATCH")
            known_remote_ids = [e["evidence"]["providerRequestId"] for e in provider_evidence[match[0]["attempt_id"]]
                                if e["disposition"] == "accepted" and e["evidence"].get("providerRequestId") is not None]
            require(known_remote_ids and all(ident == wire["sandboxId"] for ident in known_remote_ids), "MODAL_RPC_SETTLEMENT_REMOTE_ID_MISMATCH")
            linked = [attempt_map[match[0]["attempt_id"]]]
            kind = "modal_budgeted_rpc"
        elif physical:
            linked = [attempt_map[row["attempt_id"]] for row in dispatches.values()
                      if row["provider"] == "modal" and row["operation"] == "modal:" + physical + ":create"]
        observe(kind, wire, linked, "modal", wire.get("sandboxId"), qualification="Official SDK loopback gRPC; no VM execution or actual bill")
    for a in attempts:
        if "second_refusal" in cohort:
            require(a["observed_dispatches"] == 1 and a["state"] == "accepted", "CONTROLLED_ATTEMPT_OBSERVATION_NOT_BIJECTIVE")
        elif a["attempt_kind"] == "model" or a["provider"] == "modal":
            require(a["observed_dispatches"] == 1, "MODEL_OR_MODAL_ATTEMPT_OBSERVATION_NOT_BIJECTIVE")
        elif a["provider"] == "parallel":
            require(a["observed_dispatches"] <= 1, "DUPLICATE_PROVIDER_CREATE")
            require(a["state"] != "accepted" or a["observed_dispatches"] == 1, "ACCEPTED_PROVIDER_MISSING_WIRE")
    counts, opening, fresh, unused, adopted = {}, collections.Counter(), collections.Counter(), collections.Counter(), collections.Counter()
    for row in tables.get("api_rate_limits", []):
        parts = row["bucket_key"].split(":")
        if parts[0] == "budget":
            key = tuple(parts[1:5])
            require(key not in counts and day(row["window_started_at"]) == parts[4], "COUNTER_IDENTITY_MISMATCH")
            counts[key] = number(row["count"])
    for row in tables.get("provider_budget_opening_balances", []):
        opening[bucket(row)] += number(row["quantity"])
    for row in reservations.values():
        if row["state"] != "released":
            (adopted if row["legacy_adopted"] else fresh)[bucket(row)] += number(row["quantity"])
    grant_map = unique(tables.get("provider_budget_grants", []), "id", "GRANT")
    for debit in reservations.values():
        if debit["grant_id"]:
            grant = grant_map[debit["grant_id"]]
            require(bucket(debit) == bucket(grant) and debit["unit"] == grant["unit"] == "submissions"
                    and number(debit["cap"]) == number(grant["cap"]), "BOUND_GRANT_POLICY_IDENTITY_MISMATCH")
    for row in grant_map.values():
        bound = sum(number(r["quantity"]) for r in reservations.values() if r["grant_id"] == row["id"])
        require(number(row["capacity"]) == bound + number(row["remaining"]) + number(row["reclaimed"]), "GRANT_CAPACITY_MISMATCH")
        unused[bucket(row)] += number(row["remaining"])
        grants_out.append({"cohort": name, "tenant_id": row["tenant_id"], "provider": row["provider"],
                           "accepted_day_utc": day(row["accepted_day"]), "cap_submissions": number(row["cap"]), "grant_id": row["id"],
                           "allocated_submissions": number(row["capacity"]), "bound_submissions": bound,
                           "free_submissions": number(row["remaining"]), "reclaimed_submissions": number(row["reclaimed"])})
    for key in set(counts) | set(opening) | set(fresh) | set(unused) | set(adopted):
        require(counts.get(key, 0) == opening[key] + fresh[key] + unused[key], "DAILY_CAPACITY_CONSERVATION_FAILURE")
        require(adopted[key] <= opening[key], "ADOPTED_QUANTITY_EXCEEDS_OPENING")
    # Compare against scenario auditors after deriving the rows from raw exports.
    reference = {}
    for row in cohort["reference"]:
        ident = row.get("debit_id") or row["reservation_id"]
        require(ident not in reference, "DUPLICATE_REFERENCE_DEBIT")
        reference[ident] = row
    require(set(reference) == {row["debit_id"] for row in debits}, "INDEPENDENT_DEBIT_SET_DISAGREEMENT")
    for row in debits:
        previous = reference[row["debit_id"]]
        require(row["owner_id"] == previous.get("owner_id", previous.get("run_id")), "INDEPENDENT_DEBIT_OWNER_DISAGREEMENT")
        require(row["first_attempt_id"] == previous["attempt_id"], "INDEPENDENT_FIRST_ATTEMPT_DISAGREEMENT")
        for field in ("tenant_id", "owner_attempt_id", "provider", "grant_id"):
            if field in previous:
                require((row[field] or "") == previous[field], "INDEPENDENT_DEBIT_" + field.upper() + "_DISAGREEMENT")
        require(row["state"] == previous.get("state", previous.get("debit_state")), "INDEPENDENT_DEBIT_STATE_DISAGREEMENT")
        require(row["accepted_day_utc"] == previous["accepted_day"][:10], "INDEPENDENT_DEBIT_DAY_DISAGREEMENT")
        require(row["cap"] == number(previous.get("cap", previous.get("cap_submissions"))), "INDEPENDENT_DEBIT_CAP_DISAGREEMENT")
        for quantity in ("input_tokens", "output_tokens", "submissions"):
            prior = previous.get(quantity, previous.get("reserved_submissions") if quantity == "submissions" else None)
            require(row[quantity] == number(prior), "INDEPENDENT_DEBIT_QUANTITY_DISAGREEMENT")
    return debits, attempts, observations, grants_out, refusals


def write_csv(path, rows, fields):
    with path.open("w", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=fields)
        writer.writeheader()
        writer.writerows(rows)


def run(args):
    inputs = Inputs()
    cases = cohorts(args, inputs)
    output = Path(args.output)
    require(not output.exists(), "FRESH_OUTPUT_DIRECTORY_REQUIRED")
    all_debits, all_attempts, all_observations, all_grants, all_refusals, cohort_counts = [], [], [], [], [], {}
    for case in cases:
        debits, attempts, observations, grants, refusals = reconcile_one(case)
        all_debits.extend(debits); all_attempts.extend(attempts); all_observations.extend(observations); all_grants.extend(grants)
        all_refusals.extend(refusals)
        cohort_counts[case["name"]] = {"debits": len(debits), "attempt_journals": len(attempts),
                                     "observations": dict(collections.Counter(o["observation_kind"] for o in observations)),
                                     "known_input_tokens": sum(d["input_tokens"] or 0 for d in debits),
                                     "known_output_tokens": sum(d["output_tokens"] or 0 for d in debits),
                                     "unknown_token_debits": sum(d["unit"] == "tokens" and (d["input_tokens"] is None or d["output_tokens"] is None) for d in debits),
                                     "submission_states": dict(collections.Counter({state: sum(d["submissions"] for d in debits if d["unit"] == "submissions" and d["state"] == state)
                                                                                   for state in {d["state"] for d in debits if d["unit"] == "submissions"}})),
                                     "actual_money_unknown_debits": len(debits), "free_grant_submissions": sum(g["free_submissions"] for g in grants),
                                     "reclaimed_grant_submissions": sum(g["reclaimed_submissions"] for g in grants),
                                     "rehydrated_attempts": sum(a["rehydrated_prior_cut"] for a in attempts),
                                     "second_budget_refusals": len(refusals) if "second_refusal" in case else None}
    unique(all_debits, "debit_id", "CROSS_COHORT_DEBIT")
    unique(all_attempts, "attempt_id", "CROSS_COHORT_ATTEMPT")
    negative = []
    # Finite corruptions of raw receipts establish that this is more than a CSV merge.
    for label, index, mutate in [
        ("duplicate_model_attempt", 0, lambda c: c["tables"]["llm_usage_attempts"].append(copy.deepcopy(c["tables"]["llm_usage_attempts"][0]))),
        ("invented_model_charge", 0, lambda c: c["tables"]["llm_usage_attempts"][0].update(money_usd="1.0")),
        ("changed_submission_cap", 0, lambda c: c["tables"]["provider_budget_reservations"][0].update(cap="9")),
        ("lost_provider_create", 0, lambda c: c["http"].pop(next(i for i, w in enumerate(c["http"]) if w["method"] == "POST"))),
        ("lost_atomic_budget_link", 2, lambda c: c["tables"]["provider_budget_dispatch_debits"].remove(next(
            edge for edge in c["tables"]["provider_budget_dispatch_debits"] if sum(
                other["attempt_id"] == edge["attempt_id"] for other in c["tables"]["provider_budget_dispatch_debits"]) > 1))),
        ("lost_free_grant_credit", 1, lambda c: next(g for g in c["tables"]["provider_budget_grants"] if number(g["remaining"]) > 0).update(remaining="0")),
        ("changed_work_owner", 0, lambda c: c["tables"]["llm_usage_attempts"][0].update(work_id=c["tables"]["llm_usage_attempts"][1]["work_id"])),
        ("changed_settlement_tenant", 0, lambda c: c["tables"]["provider_budget_settlements"][0].update(tenant_id="00000000-0000-4000-8000-000000000001")),
        ("changed_grant_provider", 1, lambda c: next(g for g in c["tables"]["provider_budget_grants"] if any(
            d["grant_id"] == g["id"] for d in c["tables"]["provider_budget_reservations"])).update(provider="unrelated-provider")),
        ("changed_readback_remote_id", 1, lambda c: next(w for w in c["http"] if w["method"] == "GET").update(remoteId="unrelated-remote-id")),
        ("changed_provider_owner_kind", 0, lambda c: c["tables"]["provider_budget_reservations"][0].update(owner_kind="unrelated-owner")),
        ("changed_modal_settlement_remote_id", 2, lambda c: next(e for e in c["tables"]["provider_budget_settlements"]
            if e["evidence"].get("provider") == "modal").get("evidence").update(providerRequestId="unrelated-sandbox")),
        ("lost_second_budget_rollback", 5, lambda c: c["second_refusal"]["queries"].remove(next(q
            for q in c["second_refusal"]["queries"] if q["phase"] == "refusal" and q["query"].strip() == "ROLLBACK TO SAVEPOINT provider_budget_dispatch"))),
        ("lost_first_budget_execution", 5, lambda c: next(q for q in c["second_refusal"]["queries"]
            if q["phase"] == "refusal" and q["query"].lstrip().startswith("INSERT INTO finnor_os.provider_budget_reservations")).get("result").update(rowCount=0)),
        ("invented_refused_provider_send", 5, lambda c: c["second_refusal"]["provider"].append(dict(
            c["second_refusal"]["provider"][0], body={**c["second_refusal"]["provider"][0]["body"],
            "runId": c["second_refusal"]["cases"]["refusal"]["runId"]}))),
        ("committed_before_later_rollback", 5, lambda c: c["second_refusal"]["queries"].append(dict(
            next(q for q in c["second_refusal"]["queries"] if q["phase"] == "refusal"
                 and q["query"].strip() == "RELEASE SAVEPOINT provider_budget_dispatch"),
            ordinal=max(q["ordinal"] for q in c["second_refusal"]["queries"] if q["phase"] == "refusal"
                        and q["query"].strip() == "RELEASE SAVEPOINT provider_budget_dispatch") + 0.5,
            query="COMMIT", result={"command": "COMMIT", "rowCount": None, "fields": [], "rows": []}))),
        ("changed_refused_operation", 5, lambda c: next(q for q in c["second_refusal"]["queries"]
            if q["phase"] == "refusal" and q["query"].lstrip().startswith("INSERT INTO finnor_os.provider_budget_dispatches")).get("values").__setitem__(7, "modal:unrelated:create")),
    ]:
        altered = copy.deepcopy(cases[index]); mutate(altered)
        try:
            reconcile_one(altered)
        except (ValueError, KeyError) as error:
            negative.append({"case": label, "rejected": True, "reason": str(error)})
        else:
            raise ValueError("CORRUPTION_NOT_DETECTED:" + label)
    output.mkdir(parents=True)
    write_csv(output / "debit-ledger.csv", all_debits, DEBIT_FIELDS)
    write_csv(output / "attempt-ledger.csv", all_attempts, ATTEMPT_FIELDS)
    write_csv(output / "provider-observations.csv", all_observations, OBS_FIELDS)
    write_csv(output / "grant-capacity.csv", all_grants, GRANT_FIELDS)
    write_csv(output / "second-budget-refusal.csv", all_refusals, REFUSAL_FIELDS)
    money_fields = ["cohort", "debit_id", "budget_unit", "money_unit", "actual_money_usd", "actual_money_status"]
    write_csv(output / "money-observations.csv", [{"cohort": d["cohort"], "debit_id": d["debit_id"],
        "budget_unit": d["unit"], "money_unit": "USD", "actual_money_usd": d["actual_money_usd"],
        "actual_money_status": d["actual_money_status"]} for d in all_debits], money_fields)
    result = {"schema": "finnor.independent-consolidated-debit-ledger.v2", "status": "PASS",
              "auditor_sha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(), "input_sha256": inputs.hashes,
              "debit_rows": len(all_debits), "attempt_journal_rows": len(all_attempts), "second_budget_refusal_rows": len(all_refusals), "cohorts": cohort_counts,
              "negative_cases": negative, "actual_money_total_usd": None,
              "qualification": ["Controlled provider evidence only; no live-provider billing reconciliation is claimed.",
                                "Custom adapter callbacks do not establish hidden physical sends or retries.",
                                "Modal records include all official-SDK loopback RPCs, with only create and stdin counted as budgeted RPCs; no VM ran.",
                                "The signed prior-day journal is rehydrated explicitly; model prior-day admission uses an explicit clock cut.",
                                "This finite combined cut contains selected completed model calls. An additional unresolved/fallback/no-send model attempt fails this checker instead of being silently omitted; those separate integration tests are not part of this cut.",
                                "Native Shinka engine execution is established by the separate native scenario audit; this checker verifies its accounting identities and linked Modal protocol observations.",
                                "The separate second-budget fixture replaces only the optimizer adapter. Its accepted seed and rolled-back refusal use real signed routes, queue claims and checkpoint transactions; it is not another native optimizer execution.",
                                "The second-budget CSV records that additional refusal only; frozen-trace and native-scenario refusals retain their separate measured reports.",
                                "Held debits and unused grants are separate quantities. Unknown actual money stays empty, not zero.",
                                "Performance qualification is separate; this ledger does not establish the 100x CPU target."],
              "output_sha256": {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(output.glob("*.csv"))}}
    (output / "reconciliation.json").write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps({k: result[k] for k in ("status", "debit_rows", "attempt_journal_rows", "cohorts", "negative_cases")}, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for option in ("replay", "signed", "native", "rollover", "second-refusal", "output"):
        parser.add_argument("--" + option, required=True)
    run(parser.parse_args())
