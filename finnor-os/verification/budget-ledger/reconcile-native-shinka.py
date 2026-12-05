#!/usr/bin/env python3
"""Reconcile native Shinka budget receipts without importing application code.

This verifies an official-SDK loopback protocol fixture. Its Modal service never
executes guest code. The original S3/S4/S5 outputs are checked as recorded owner
receipts, not reclassified as live provider, isolation, or business-effect proof.
"""
import argparse
import base64
import csv
import hashlib
import json
import re
from collections import Counter, defaultdict
from datetime import datetime, timedelta
from pathlib import Path


TABLES = (
    "provider_budget_opening_balances", "provider_budget_dispatches", "provider_budget_reservations",
    "provider_budget_dispatch_debits", "provider_budget_settlements", "provider_budget_grants", "api_rate_limits",
    "llm_usage_attempts", "llm_usage_settlements", "llm_usage_daily", "llm_calls", "jobs", "job_delivery_attempts",
    "capability_runs", "capability_run_events",
)
STAGES = ("before-success", "after-success", "after-refusal", "after-reclamation")
CREATE_METHODS = {"SandboxCreate", "SandboxCreateV2"}
STDIN_METHODS = {"SandboxStdinWrite", "SandboxStdinWriteV2"}
TERMINATE_METHODS = {"SandboxTerminate", "SandboxTerminateV2"}


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


def digest(value):
    return hashlib.sha256(canonical(value).encode()).hexdigest()


def instant(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def day(value):
    return value[:10]


def unique(rows, key, label):
    indexed = {key(row): row for row in rows}
    require(len(indexed) == len(rows), "DUPLICATE_IDENTITY:" + label)
    return indexed


def row_map(rows, field="id"):
    return unique(rows, lambda row: row[field], field)


def bucket_key(row):
    return row["tenant_id"], row["provider"], row["metric"], day(row["accepted_day"])


def named_values(value, field):
    """Handle protobuf map fields and repeated key/value tag fields."""
    found = []
    if isinstance(value, dict):
        if field in value:
            found.append(value[field])
        if value.get("key") == field and "value" in value:
            found.append(value["value"])
        for child in value.values():
            found.extend(named_values(child, field))
    elif isinstance(value, list):
        for child in value:
            found.extend(named_values(child, field))
    return found


def insert_values(record, table):
    """Read named columns from an observed parameterized INSERT, not app code."""
    pattern = r"INSERT\s+INTO\s+(?:\"?finnor_os\"?\.)?\"?" + re.escape(table) + r"\"?\s*\(([^)]+)\)\s*VALUES\s*\(([^)]+)\)"
    match = re.search(pattern, record["query"], re.I | re.S)
    if not match:
        return None
    columns = [part.strip().strip('"') for part in match[1].split(",")]
    expressions = match[2].split(",")
    require(len(columns) == len(expressions), "INSERT_WITNESS_COLUMN_COUNT:" + table)
    result = {}
    for column, expression in zip(columns, expressions):
        parameter = re.fullmatch(r"\s*\$(\d+)(?:::[\w.\[\]]+)?\s*", expression)
        require(parameter is not None, "UNSUPPORTED_INSERT_WITNESS_EXPRESSION:" + table + ":" + column)
        result[column] = record["values"][int(parameter[1]) - 1]
    return result


def transaction_witness(records):
    """Identify actual transaction commits and rolled-back savepoint inserts."""
    active, transactions, inserts = {}, [], []
    for record in sorted(records, key=lambda row: row["ordinal"]):
        query = record["query"].strip()
        pid = record["backendPid"]
        if re.match(r"^BEGIN(?:\s|$)", query, re.I):
            require(pid not in active, "OVERLAPPING_TRANSACTION_WITNESS")
            active[pid] = {"begin": record, "end": None, "state": "open", "inserts": [], "savepoints": {}}
            transactions.append(active[pid])
            continue
        current = active.get(pid)
        savepoint = re.match(r"^SAVEPOINT\s+(\w+)", query, re.I)
        rollback_to = re.match(r"^ROLLBACK\s+TO(?:\s+SAVEPOINT)?\s+(\w+)", query, re.I)
        release = re.match(r"^RELEASE(?:\s+SAVEPOINT)?\s+(\w+)", query, re.I)
        if savepoint and not record["error"]:
            require(current is not None, "SAVEPOINT_WITHOUT_TRANSACTION_WITNESS")
            current["savepoints"][savepoint[1]] = len(current["inserts"])
        elif rollback_to and not record["error"]:
            require(current is not None and rollback_to[1] in current["savepoints"], "ROLLBACK_WITHOUT_SAVEPOINT_WITNESS")
            for insertion in current["inserts"][current["savepoints"][rollback_to[1]]:]:
                insertion["rolledBack"] = True
        elif release and not record["error"] and current:
            current["savepoints"].pop(release[1], None)
        elif re.match(r"^(COMMIT|ROLLBACK)(?:\s|$)", query, re.I):
            require(current is not None, "TRANSACTION_END_WITHOUT_BEGIN_WITNESS")
            current["end"] = record
            current["state"] = "committed" if query.upper().startswith("COMMIT") and not record["error"] else "rolled_back"
            active.pop(pid)
        values = insert_values(record, "provider_budget_dispatches")
        if values is not None:
            require(current is not None, "DISPATCH_INSERT_WITHOUT_TRANSACTION_WITNESS")
            insertion = {"record": record, "values": values, "transaction": current, "rolledBack": False}
            current["inserts"].append(insertion)
            inserts.append(insertion)
    require(not active, "UNFINISHED_TRANSACTION_WITNESS")
    return transactions, inserts


def conserve(snapshot, stage):
    opening = unique(snapshot["provider_budget_opening_balances"], bucket_key, stage + ":opening")
    debits = row_map(snapshot["provider_budget_reservations"])
    grants = row_map(snapshot["provider_budget_grants"])
    counters, markers = {}, {}
    for row in snapshot["api_rate_limits"]:
        parts = row["bucket_key"].split(":")
        require(len(parts) >= 5 and parts[0] in {"budget", "budget-reservation"}, "UNEXPECTED_COUNTER_KEY")
        key = (parts[1], parts[2], parts[3], parts[4])
        require(day(row["window_started_at"]) == parts[4], "COUNTER_WINDOW_DAY_MISMATCH")
        target = counters if parts[0] == "budget" else markers
        target_key = key if parts[0] == "budget" else key + (":".join(parts[5:]),)
        require(target_key not in target, "DUPLICATE_COUNTER_OR_MARKER")
        target[target_key] = int(row["count"])
    active, adopted, unused = Counter(), Counter(), Counter()
    for debit in debits.values():
        require(debit["unit"] == "submissions" and debit["metric"] == "capability_submissions", "SUBMISSION_UNIT_MISMATCH")
        key, quantity = bucket_key(debit), int(debit["quantity"])
        require(quantity > 0, "NONPOSITIVE_DEBIT")
        live_quantity = quantity if debit["state"] != "released" else 0
        (adopted if debit["legacy_adopted"] else active)[key] += live_quantity
        marker_count = markers.get(key + (debit["reservation_key"],), 0)
        require(marker_count >= live_quantity if debit["legacy_adopted"] else marker_count == live_quantity, "MARKER_DEBIT_MISMATCH")
    grant_rows = []
    for grant_id, grant in grants.items():
        require(grant["unit"] == "submissions", "GRANT_UNIT_MISMATCH")
        used = sum(int(row["quantity"]) for row in debits.values() if row["grant_id"] == grant_id)
        remaining, reclaimed, capacity = (int(grant[field]) for field in ("remaining", "reclaimed", "capacity"))
        require(capacity == remaining + reclaimed + used, "GRANT_CAPACITY_NOT_CONSERVED")
        unused[bucket_key(grant)] += remaining
        grant_rows.append({"grant_id": grant_id, "provider": grant["provider"], "cap": int(grant["cap"]),
                           "capacity": capacity, "remaining": remaining, "reclaimed": reclaimed, "bound_debits": used})
    bucket_rows = []
    for key in sorted(set(counters) | set(opening) | set(active) | set(adopted) | set(unused)):
        historical = int(opening.get(key, {}).get("quantity", 0))
        expected = historical + active[key] + unused[key]
        require(counters.get(key, 0) == expected, "DAILY_COUNTER_NOT_CONSERVED:" + stage + ":" + key[1])
        require(adopted[key] <= historical, "ADOPTED_DEBITS_EXCEED_OPENING_BALANCE")
        bucket_rows.append({"tenant_id": key[0], "provider": key[1], "metric": key[2], "accepted_day": key[3],
                            "counter": counters.get(key, 0), "opening": historical, "active_nonadopted": active[key],
                            "adopted_overlap": adopted[key], "unused_grants": unused[key]})
    return {"stage": stage, "buckets": bucket_rows, "grants": grant_rows}


class Reconciler:
    def __init__(self, source, output, checkout):
        self.source, self.output, self.checkout = source, output, checkout
        self.inputs = {}

    def load(self, name):
        content = (self.source / name).read_bytes()
        self.inputs[name] = hashlib.sha256(content).hexdigest()
        return json.loads(content)

    def save(self, name, value):
        (self.output / name).write_text(json.dumps(value, indent=2, allow_nan=False) + "\n")

    def csv(self, name, rows):
        require(bool(rows), "EMPTY_OUTPUT_LEDGER:" + name)
        with (self.output / name).open("w", newline="") as handle:
            writer = csv.DictWriter(handle, fieldnames=list(rows[0]))
            writer.writeheader()
            writer.writerows(rows)

    def run(self):
        result = self.load("result.json")
        require(result["status"] == "PASS" and result["sourcesUnchanged"], "SOURCE_RUN_DID_NOT_PASS")
        require(result["before"] == result["after"] and not result["failure"] and not result["cleanupErrors"], "SOURCE_RUN_INCOMPLETE")
        for item in result["before"]:
            require(hashlib.sha256((self.checkout / item["path"]).read_bytes()).hexdigest() == item["sha256"], "CURRENT_SOURCE_DIFFERS:" + item["path"])
        limits = result["limits"]
        require(limits == {"shinkaDailyCap": 2, "initialModalDailyCap": 100, "refusalModalDailyCap": 4,
                           "deadlineMs": 300000, "generations": 2, "disjointGrants": True}, "FIXTURE_LIMITS_CHANGED")
        cases, queries = self.load("run-cases.json"), self.load("provider-query-journal.json")
        require(set(cases) == {"success", "refusal"}, "OFFERED_RUN_POPULATION_CHANGED")
        unique(queries, lambda row: row["ordinal"], "query-ordinal")
        require(all(row["completedAt"] for row in queries), "UNFINISHED_QUERY_WITNESS")
        roles = self.load("roles.json")
        for label in cases:
            require(any(row["label"] == label + ":signed-intake" and row["role"] == "finnor_app" for row in roles), "MISSING_APP_ROLE_RECEIPT")
            for suffix in (":worker-esm", ":worker-route"):
                require(any(row["label"] == label + suffix and row["role"] == "finnor_worker" for row in roles), "MISSING_WORKER_ROLE_RECEIPT")
        authority = self.load("authority.json")
        require(authority["invalid"]["status"] == 401 and authority["foreignRead"]["status"] == 404, "AUTHORITY_REFUSAL_MISMATCH")
        snapshots = {stage: {table: self.load(stage + "/" + table + ".json") for table in TABLES} for stage in STAGES}
        metas = {stage: self.load(stage + "/snapshot.json") for stage in STAGES}
        conservation = [conserve(snapshots[stage], stage) for stage in STAGES]
        final = snapshots["after-reclamation"]
        initial = snapshots["before-success"]
        require(not initial["provider_budget_reservations"] and not initial["provider_budget_dispatches"]
                and not initial["provider_budget_opening_balances"] and not initial["provider_budget_grants"], "BUDGET_FIXTURE_NOT_FRESH")
        runs, jobs, deliveries = row_map(final["capability_runs"]), row_map(final["jobs"]), row_map(final["job_delivery_attempts"])
        require(set(runs) == {value["runId"] for value in cases.values()}, "UNEXPLAINED_CAPABILITY_RUN")
        attempts = row_map(final["provider_budget_dispatches"], "attempt_id")
        debits, grants = row_map(final["provider_budget_reservations"]), row_map(final["provider_budget_grants"])
        links = unique(final["provider_budget_dispatch_debits"], lambda row: (row["tenant_id"], row["attempt_id"], row["reservation_id"]), "debit-link")
        settlements = unique(final["provider_budget_settlements"], lambda row: (row["tenant_id"], row["evidence_key"]), "provider-evidence")
        for link in links.values():
            require(link["attempt_id"] in attempts and link["reservation_id"] in debits, "ORPHAN_DISPATCH_DEBIT_LINK")
            attempt, debit = attempts[link["attempt_id"]], debits[link["reservation_id"]]
            require(link["tenant_id"] == attempt["tenant_id"] == debit["tenant_id"] == result["tenant"]
                    and attempt["owner_id"] == debit["owner_id"] and debit["owner_kind"] == "capability_run", "DEBIT_OWNER_OR_TENANT_MISMATCH")
            require(debit["first_attempt_id"] in attempts and day(debit["accepted_day"]) == day(attempt["accepted_day"]), "DEBIT_ORIGINAL_ATTEMPT_OR_DAY_MISMATCH")
        success_id, refusal_id = cases["success"]["runId"], cases["refusal"]["runId"]
        require(cases["success"]["acceptedDay"] == cases["refusal"]["acceptedDay"], "UNCONTROLLED_UTC_ROLLOVER")
        for label, case in cases.items():
            run = runs[case["runId"]]
            require(case["intake"]["status"] == 202 and case["readback"]["status"] == 200, "SIGNED_ROUTE_STATUS_MISMATCH")
            require(run["tenant_id"] == result["tenant"] and run["principal_id"] == result["principal"], "RUN_OWNER_MISMATCH")
            require(run["kind"] == "shinka_evolve" and run["job_id"] == case["jobId"], "RUN_JOB_MISMATCH")
            require(run["request_digest"] == case["requestDigest"] and run["request"] == case["input"], "RUN_REQUEST_MISMATCH")
            require(run["deadline_at"] == case["originalDeadline"] == case["readback"]["body"]["run"]["deadlineAt"], "ACCEPTED_DEADLINE_CHANGED")
            accepted = (instant(run["deadline_at"]) - timedelta(milliseconds=run["request"]["timeoutMs"])).date().isoformat()
            require(accepted == case["acceptedDay"], "ACCEPTED_DAY_MISMATCH")
            require(jobs[run["job_id"]]["payload"]["runId"] == run["id"], "JOB_PAYLOAD_OWNER_MISMATCH")
            require(run["status"] == ("SUCCEEDED" if label == "success" else "UNKNOWN"), "BUSINESS_OUTCOME_MISMATCH")
        require(instant(runs[success_id]["completed_at"]) <= instant(runs[success_id]["deadline_at"]), "SUCCESS_MISSED_ORIGINAL_DEADLINE")
        transactions, insertions = transaction_witness(queries)
        committed = {}
        refused_insertions = []
        for insertion in insertions:
            values, observed = insertion["values"], insertion["record"]
            if observed["error"] or observed["result"]["rowCount"] == 0:
                continue
            require(observed["result"]["rowCount"] == 1, "DISPATCH_INSERT_ROWCOUNT_MISMATCH")
            if insertion["transaction"]["state"] == "committed" and not insertion["rolledBack"]:
                require(values["attempt_id"] not in committed, "REPEATED_COMMITTED_ATTEMPT_INSERT")
                committed[values["attempt_id"]] = insertion
            elif values["provider"] == "modal" and values["owner_id"] == refusal_id:
                require(insertion["rolledBack"], "REFUSED_MODAL_INSERT_LACKS_SAVEPOINT_ROLLBACK")
                evidence = json.loads(values["evidence"]) if isinstance(values["evidence"], str) else values["evidence"]
                requested = {item["provider"]: item for item in evidence["requestedBudgets"]}
                require(set(requested) == {"shinka", "modal"} and requested["shinka"]["cap"] == 2
                        and requested["modal"]["cap"] == 4, "REFUSAL_NOT_BOUND_TO_BOTH_REAL_BUDGETS")
                require(values["attempt_id"] not in attempts, "PHANTOM_REFUSED_MODAL_ATTEMPT_COMMITTED")
                refused_insertions.append(insertion)
        require(set(committed) == set(attempts), "COMMITTED_ATTEMPTS_AND_QUERY_WITNESS_DIFFER")
        require(bool(refused_insertions), "NO_OBSERVED_SECOND_PROVIDER_REFUSAL")
        require(not any(row["run_id"] == refusal_id and row["kind"] == "PROVIDER_DISPATCH"
                        and row["body"].get("sandboxes") for row in final["capability_run_events"]), "REFUSED_CHILD_CHECKPOINT_COMMITTED")
        rollback_queries = [row for row in queries if row["phase"] == "refusal" and re.search(r"ROLLBACK\s+TO\s+SAVEPOINT\s+provider_budget_dispatch", row["query"], re.I) and not row["error"]]
        require(len(rollback_queries) >= len(refused_insertions), "ATOMIC_REFUSAL_ROLLBACK_WITNESS_MISSING")
        for attempt in attempts.values():
            run = runs[attempt["owner_id"]]
            evidence = attempt["evidence"]
            require(attempt["tenant_id"] == run["tenant_id"] and attempt["owner_kind"] == "capability_run", "ATTEMPT_OWNER_MISMATCH")
            require(attempt["request_digest"] == run["request_digest"] == evidence["requestDigest"], "ATTEMPT_REQUEST_MISMATCH")
            require(day(attempt["accepted_day"]) == cases["success"]["acceptedDay"], "ATTEMPT_DAY_MISMATCH")
            require(attempt["attempt_id"] == run["id"] + ":" + evidence["claimToken"] + ":" + attempt["operation"], "EXACT_ATTEMPT_ID_MISMATCH")
            own = [row for row in deliveries.values() if row["job_id"] == run["job_id"] and row["claim_token"] == evidence["claimToken"]]
            require(len(own) == 1 and int(own[0]["claim_fence"]) == evidence["claimFence"]
                    and own[0]["worker_id"] == evidence["workerId"], "CLAIM_BINDING_MISMATCH")
            require(evidence["runId"] == run["id"] and evidence["jobId"] == run["job_id"], "ATTEMPT_EVIDENCE_OWNER_MISMATCH")
            event_matches = [row for row in final["capability_run_events"] if row["run_id"] == run["id"]
                             and row["kind"] == "PROVIDER_DISPATCH" and digest(row["body"]) == evidence["stateDigest"]]
            require(len(event_matches) == 1, "FENCED_DISPATCH_STATE_RECEIPT_MISMATCH")
            linked = [debits[row["reservation_id"]] for row in links.values() if row["attempt_id"] == attempt["attempt_id"]]
            requested = evidence["requestedBudgets"]
            require(len(linked) == len(requested), "DISPATCH_REQUIREMENT_COUNT_MISMATCH")
            for item in requested:
                found = [row for row in linked if row["provider"] == item["provider"] and row["reservation_key"] == item["reservationKey"]]
                require(len(found) == 1 and int(found[0]["quantity"]) == item["quantity"] == 1
                        and int(found[0]["cap"]) == item["cap"] and item["unit"] == "submissions", "DISPATCH_DEBIT_POLICY_MISMATCH")
            require({row["provider"] for row in linked} == ({"modal", "shinka"} if attempt["provider"] == "modal" else {"shinka"}), "MULTI_PROVIDER_ATOMIC_BINDING_MISSING")
        for fact in settlements.values():
            attempt = attempts[fact["attempt_id"]]
            require(fact["tenant_id"] == attempt["tenant_id"], "SETTLEMENT_TENANT_MISMATCH")
            expected = {"attemptId": fact["attempt_id"], "disposition": fact["disposition"], "evidence": fact["evidence"], "providers": [attempt["provider"]]}
            require(digest(expected) == fact["evidence_digest"], "PROVIDER_EVIDENCE_HASH_MISMATCH")
            require(fact["disposition"] == "accepted" and fact["evidence"]["actualMoney"] is None, "UNSUPPORTED_SETTLEMENT_OR_INVENTED_MONEY")
            actual_ids = {row["reservation_id"] for row in links.values() if row["attempt_id"] == fact["attempt_id"]
                          and debits[row["reservation_id"]]["provider"] == attempt["provider"]}
            require(set(fact["reservation_ids"]) == actual_ids, "SETTLEMENT_RELEASES_OR_SETTLES_OTHER_PROVIDER")
        require(len(debits) == 6 and len(attempts) == 10, "EXPECTED_DEBIT_OR_ATTEMPT_POPULATION_DIFFERS")
        require(all(not row["legacy_adopted"] and row["cap_source"] == "dispatch_admission" for row in debits.values()), "UNEXPECTED_LEGACY_ADOPTION")
        modal_debits = [row for row in debits.values() if row["provider"] == "modal"]
        primary_debits = [row for row in debits.values() if row["provider"] == "shinka"]
        require(len(modal_debits) == 4 and all(row["owner_id"] == success_id and row["state"] == "settled" and int(row["cap"]) == 100 for row in modal_debits), "MODAL_DEBIT_POPULATION_MISMATCH")
        require(len(primary_debits) == 2 and {row["owner_id"] for row in primary_debits} == {success_id, refusal_id}
                and all(int(row["cap"]) == 2 for row in primary_debits), "PRIMARY_DEBIT_POPULATION_MISMATCH")
        require(next(row for row in primary_debits if row["owner_id"] == success_id)["state"] == "settled"
                and next(row for row in primary_debits if row["owner_id"] == refusal_id)["state"] == "reserved", "UNRESOLVED_PRIMARY_CONSUMPTION_RELEASED")
        protocol = self.load("protocol/modal-protocol-observed.json")
        require(protocol["qualification"] == "OFFICIAL_SDK_LOOPBACK_GRPC_ONLY_NO_VM_OR_USER_CODE_EXECUTION", "PROTOCOL_QUALIFICATION_MISSING")
        rpc = list(unique(protocol["requests"], lambda row: row["ordinal"], "RPC-ordinal").values())
        require(all(row["completedAt"] and row["error"] is None for row in rpc), "FAILED_OR_UNFINISHED_RPC")
        creates = [row for row in rpc if row["method"] in CREATE_METHODS]
        supplies = [row for row in rpc if row["method"] in STDIN_METHODS]
        sandboxes = protocol["sandboxes"]
        require(len(creates) == len(sandboxes) == 4 and len({row["acceptedSandboxId"] for row in creates}) == 4, "EXTRA_OR_DUPLICATE_PROVIDER_CREATE")
        after_success_protocol, after_refusal_protocol = self.load("protocol-after-success.json"), self.load("protocol-after-refusal.json")
        for method_set in (CREATE_METHODS, STDIN_METHODS):
            population = lambda value: [row for row in value["requests"] if row["method"] in method_set]
            require(population(after_success_protocol) == population(after_refusal_protocol) == population(protocol), "REFUSAL_CAUSED_NEW_PROVIDER_SUBMISSION")
        owner_result = runs[success_id]["result"]
        require(owner_result == cases["success"]["readback"]["body"]["run"]["result"], "SIGNED_RESULT_DIFFERS_FROM_STORED_RESULT")
        physical = row_map(owner_result["sandboxes"], "physicalId")
        require(len(physical) == 4, "PHYSICAL_SANDBOX_OWNER_POPULATION_MISMATCH")
        attempt_wire = defaultdict(list)
        wire_ledger, programs = [], {}
        for create in creates:
            remote_id = create["acceptedSandboxId"]
            records = [row for row in physical.values() if row["state"].get("sandboxId") == remote_id]
            require(len(records) == 1, "PROVIDER_SANDBOX_HAS_NO_UNIQUE_PHYSICAL_OWNER")
            physical_record = records[0]
            physical_id = physical_record["physicalId"]
            tagged = named_values(create["request"], "finnor_run_id")
            names = named_values(create["request"], "name")
            for naming in rpc:
                if naming["method"] == "SandboxSetName" and naming["sandboxId"] == remote_id:
                    names.extend(named_values(naming["request"], "name"))
            require(physical_id in tagged or "finnor-" + physical_id in names, "SDK_REQUEST_LACKS_PHYSICAL_OWNER_TAG_OR_NAME")
            sandbox = sandboxes[remote_id]
            require(sandbox["terminated"] and sandbox["inputSupplied"] and sandbox["taskId"] == create["taskId"], "SANDBOX_COMPLETION_OR_TASK_ID_MISMATCH")
            require(any(row["method"] in TERMINATE_METHODS and row["sandboxId"] == remote_id for row in rpc), "TERMINATION_ACK_RPC_MISSING")
            debit = next((row for row in modal_debits if row["reservation_key"] == success_id + ":" + physical_id), None)
            require(debit is not None, "SANDBOX_HAS_NO_MODAL_DEBIT")
            operations = {suffix: [row for row in attempts.values() if row["operation"] == "modal:" + physical_id + ":" + suffix] for suffix in ("create", "stdin")}
            require(all(len(value) == 1 for value in operations.values()), "CREATE_OR_STDIN_JOURNAL_NOT_UNIQUE")
            stdin_rpc = [row for row in supplies if row["sandboxId"] == remote_id or row["taskId"] == sandbox["taskId"]]
            require(bool(stdin_rpc), "STDIN_RPC_MISSING")
            for suffix, observed_rpc in (("create", [create]), ("stdin", stdin_rpc)):
                attempt = operations[suffix][0]
                require(attempt["owner_id"] == success_id and attempt["state"] == "accepted", "RPC_ATTEMPT_NOT_ACCEPTED")
                require(any(row["attempt_id"] == attempt["attempt_id"] and row["reservation_id"] == debit["id"] for row in links.values()), "CREATE_STDIN_DO_NOT_SHARE_DEBIT")
                commit = committed[attempt["attempt_id"]]["transaction"]["end"]
                for observed_rpc_row in observed_rpc:
                    require(instant(commit["completedAt"]) <= instant(observed_rpc_row["receivedAt"]), "PROVIDER_RPC_PRECEDES_DURABLE_RESERVATION_COMMIT")
                    attempt_wire[attempt["attempt_id"]].append(observed_rpc_row["ordinal"])
                    wire_ledger.append({"rpc_ordinal": observed_rpc_row["ordinal"], "method": observed_rpc_row["method"], "sandbox_id": remote_id,
                                        "physical_id": physical_id, "run_id": success_id, "attempt_id": attempt["attempt_id"], "reservation_id": debit["id"],
                                        "reservation_commit_at": commit["completedAt"], "received_at": observed_rpc_row["receivedAt"], "money_usd": None})
                accepted_facts = [row for row in settlements.values() if row["attempt_id"] == attempt["attempt_id"]]
                require(accepted_facts and all(row["evidence"]["providerRequestId"] == remote_id for row in accepted_facts), "RPC_ACCEPTANCE_EVIDENCE_ID_MISMATCH")
            payload = bytearray()
            eof_count = 0
            for row in sorted(stdin_rpc, key=lambda entry: entry["ordinal"]):
                request = row["request"]
                content = base64.b64decode(request.get("data", request.get("input", "")), validate=True)
                offset = int(request.get("offset", len(payload) if row["method"] == "SandboxStdinWrite" else 0))
                require(0 <= offset <= len(payload), "STDIN_BYTES_HAVE_GAP")
                overlap = min(len(content), len(payload) - offset)
                require(payload[offset:offset + overlap] == content[:overlap], "CONFLICTING_REPEATED_STDIN_BYTES")
                payload[offset:offset + len(content)] = content
                eof_count += bool(request.get("eof", False))
            require(eof_count >= 1, "STDIN_EOF_NOT_OBSERVED")
            program = json.loads(payload)
            require(hashlib.sha256(program["code"].encode()).hexdigest() == program["codeSha256"] == physical_record["candidateSha256"], "CANDIDATE_CODE_DIGEST_MISMATCH")
            for source in program["sources"]:
                require(hashlib.sha256(base64.b64decode(source["bytesBase64"], validate=True)).hexdigest() == source["sha256"], "PROGRAM_SOURCE_BYTES_MISMATCH")
            programs[remote_id] = program
        require(len(wire_ledger) == len(creates) + len(supplies), "UNMATCHED_CREATE_OR_STDIN_RPC")
        snapshot_debits = lambda stage: row_map(snapshots[stage]["provider_budget_reservations"])
        snapshot_grants = lambda stage: row_map(snapshots[stage]["provider_budget_grants"])
        require(snapshot_debits("after-refusal") == snapshot_debits("after-reclamation"), "CLEANUP_CHANGED_EXISTING_DEBITS")
        success_modal_grants = {key: row for key, row in snapshot_grants("after-success").items() if row["provider"] == "modal"}
        refused_modal_grants = {key: row for key, row in snapshot_grants("after-refusal").items() if row["provider"] == "modal"}
        require(success_modal_grants == refused_modal_grants, "FAILED_DISPATCH_COMMITTED_GRANT_RECLAMATION")
        free_before = sum(int(row["remaining"]) for row in refused_modal_grants.values())
        require(free_before > 0, "NO_STRANDED_OLD_CAP_ESCROW_EXERCISED")
        rollback_reclaims = [row for row in queries if row["phase"] == "refusal" and "UPDATEfinnor_os.provider_budget_grantsSETreclaimed=reclaimed+remaining,remaining=0" in re.sub(r"\s+", "", row["query"])
                            and not row["error"] and row["result"]["rowCount"] > 0]
        require(bool(rollback_reclaims), "NO_ROLLED_BACK_OLD_CAP_RECLAMATION_WITNESS")
        reclamation = self.load("reclamation.json")
        require(reclamation["operator"] == "EXPLICIT_PROVEN_UNUSED_GRANT_RECLAMATION" and reclamation["reclaimed"] == free_before
                and reclamation["before"]["unusedModalCredit"] == free_before and reclamation["after"]["unusedModalCredit"] == 0, "EXPLICIT_RECLAMATION_AMOUNT_MISMATCH")
        require(all(int(row["remaining"]) == 0 for row in grants.values() if row["provider"] == "modal"), "UNUSED_MODAL_CREDIT_REMAINS")
        for grant_id, before_grant in refused_modal_grants.items():
            after_grant = grants[grant_id]
            require(int(after_grant["reclaimed"]) - int(before_grant["reclaimed"]) == int(before_grant["remaining"]), "RECLAIMED_GRANT_DELTA_MISMATCH")
        final_buckets = conservation[-1]["buckets"]
        require(next(row for row in final_buckets if row["provider"] == "modal")["counter"] == 4
                and next(row for row in final_buckets if row["provider"] == "shinka")["counter"] == 2, "FINAL_HARD_QUOTA_ALLOCATION_MISMATCH")
        for stage in STAGES:
            require(metas[stage]["tenant"] == result["tenant"] and metas[stage]["submissionCaps"]["shinka"] == 2, "SNAPSHOT_POLICY_OWNER_MISMATCH")
        native_checks = self.native_owner_receipts(owner_result, physical, programs)
        model_counts, token_rows = self.models(final, initial, runs, deliveries, cases)
        debit_rows = []
        for debit in sorted(debits.values(), key=lambda row: (row["provider"], row["owner_id"], row["id"])):
            debit_rows.append({"unit": "submissions", "debit_id": debit["id"], "run_id": debit["owner_id"], "attempt_id": debit["first_attempt_id"],
                               "provider": debit["provider"], "accepted_day": day(debit["accepted_day"]), "cap": int(debit["cap"]),
                               "submissions": int(debit["quantity"]), "input_tokens": None, "output_tokens": None, "money_usd": None,
                               "state": debit["state"], "qualification": "OFFICIAL_SDK_PROTOCOL_SUBMISSIONS_NO_GUEST_EXECUTION"})
        debit_rows.extend(token_rows)
        attempt_rows = [{"attempt_id": row["attempt_id"], "run_id": row["owner_id"], "provider": row["provider"], "operation": row["operation"],
                         "accepted_day": day(row["accepted_day"]), "state": row["state"],
                         "reservation_ids": ";".join(sorted(item["reservation_id"] for item in links.values() if item["attempt_id"] == row["attempt_id"])),
                         "create_or_stdin_rpcs": len(attempt_wire[row["attempt_id"]]),
                         "settlement_rows": sum(item["attempt_id"] == row["attempt_id"] for item in settlements.values()), "money_usd": None}
                        for row in sorted(attempts.values(), key=lambda entry: entry["attempt_id"])]
        self.save("snapshot-conservation.json", conservation)
        self.save("native-owner-receipts.json", native_checks)
        self.save("debit-ledger.json", debit_rows)
        self.csv("debit-ledger.csv", debit_rows)
        self.save("attempt-ledger.json", attempt_rows)
        self.csv("attempt-ledger.csv", attempt_rows)
        self.save("provider-wire-ledger.json", wire_ledger)
        self.csv("provider-wire-ledger.csv", wire_ledger)
        counts = {"offeredRuns": 2, "businessDeadlineSuccesses": 1, "businessUnknownRuns": 1,
                  "providerDispatchAttempts": len(attempts), "modalCreateDispatches": 4, "modalStdinDispatches": 4, "shinkaLogicalDispatches": 2,
                  "providerCreateRpcs": len(creates), "providerStdinRpcs": len(supplies), "providerAllRpcs": len(rpc),
                  "rpcMethods": dict(Counter(row["method"] for row in rpc)), "submissionDebits": len(debits),
                  "settledModalSubmissions": 4, "settledShinkaSubmissions": 1, "heldShinkaSubmissions": 1, "releasedSubmissions": 0,
                  "refusedChildAttemptsRolledBack": len(refused_insertions), "atomicSavepointRollbacks": len(rollback_queries),
                  "unusedOldCapModalCreditAfterRefusal": free_before, "explicitlyReclaimedModalCredit": reclamation["reclaimed"],
                  "unusedModalCreditAfterReclamation": 0, "providerSettlementEvidenceRows": len(settlements),
                  "providerSettlementInsertQueries": sum(bool(re.search(r"INSERT\s+INTO\s+finnor_os\.provider_budget_settlements", row["query"], re.I)) for row in queries),
                  "reclamationDatabaseQueries": sum(row["phase"] == "reclamation" for row in queries),
                  "observedQueryCountsByPhase": dict(Counter(row["phase"] for row in queries)), "observedQueryErrors": sum(row["error"] is not None for row in queries),
                  "queueDeliveries": len(deliveries), "queueRecoveryDeliveries": sum(max(0, sum(row["job_id"] == job_id for row in deliveries.values()) - 1) for job_id in jobs),
                  "model": model_counts, "actualMoneyUsd": None}
        self.save("result.json", {"schema": "finnor.independent-native-shinka-reconciliation.v1", "status": "PASS",
                  "inputSha256": self.inputs, "reconcilerSha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(), "counts": counts,
                  "qualification": "INDEPENDENT_OFFLINE_DEBIT_AND_PROTOCOL_RECONCILIATION_NO_PRODUCTION_MODULE_IMPORTS",
                  "limits": ["Modal is a loopback official-SDK protocol fixture and never executes submitted guest code.",
                             "The original native S3/S4/S5 owner checks are recorded receipts; this reconciler does not rerun those evaluators.",
                             "Custom proposal adapter delivery beyond its boundary, all model token usage and actual billed money remain unknown.",
                             "Unused old-cap escrow is reported before separate explicit reclamation. The unresolved Shinka debit remains held.",
                             "Database query counts and commit boundaries are observed; this correctness run supplies no database CPU performance claim."]})
        return counts

    def native_owner_receipts(self, result, physical, programs):
        pin, dataset, upstream = self.load("runtime-pin.json"), self.load("dataset.json"), self.load("upstream-allocations.json")
        require(pin["commit"] == result["optimizer"]["backend"]["commit"] == "8adc053a2ce4511ad2ac310e004c530a73fb974a", "NATIVE_OPTIMIZER_PIN_MISMATCH")
        require(pin["modalVersion"] == "1.6.2" and pin["allInstalledPythonFilesMatchPinnedGitObjects"] and pin["installedPythonFiles"], "SDK_OR_INSTALLED_SOURCE_PIN_MISMATCH")
        require(result["optimizer"]["backend"]["name"] == "ShinkaEvolve" and result["evaluator"] == "ORIGINAL_S5_EXACT_DECIMAL_ALLOCATION_CHECKER_OUTSIDE_SANDBOX", "ORIGINAL_OWNER_CHECKER_MISMATCH")
        require(result["admission"]["status"] == "BLOCKED_EXTERNAL" and result["executionAuthorityGranted"] is False
                and result["holdoutAvailableToEvolution"] is False, "CANDIDATE_GAINED_EFFECT_OR_HOLDOUT_AUTHORITY")
        require(result["holdout"]["allFeasible"] and result["holdout"]["candidate"] > result["holdout"]["baseline"], "RECORDED_HOLDOUT_CHECK_FAILED")
        require(hashlib.sha256(result["candidate"]["code"].encode()).hexdigest() == result["candidate"]["sha256"], "FINAL_CANDIDATE_DIGEST_MISMATCH")
        tasks = row_map(dataset["tasks"])
        for label in ("development", "holdout"):
            source = upstream["development" if label == "development" else "heldout"]
            require(source["status"] == 200, "UPSTREAM_ALLOCATION_OWNER_FAILED")
            require(any(task["split"] == label and task["allocationRef"] == source["body"]["certificate"]["ref"] for task in tasks.values()), "FROZEN_ALLOCATION_REFERENCE_MISMATCH")
        evaluations = result["evaluations"]
        require(len(evaluations) == 4 and sum(row["split"] == "holdout" for row in evaluations) == 2, "NATIVE_EVALUATION_POPULATION_CHANGED")
        require(len({row["sandboxId"] for row in evaluations}) == 4, "EVALUATION_SANDBOX_REUSED")
        receipts = []
        for evaluation in evaluations:
            program = programs[evaluation["sandboxId"]]
            record = next(row for row in physical.values() if row["state"]["sandboxId"] == evaluation["sandboxId"])
            require(evaluation["candidateSha256"] == record["candidateSha256"] == program["codeSha256"]
                    and evaluation["split"] == record["split"] and evaluation["correct"], "EVALUATION_PROGRAM_BINDING_MISMATCH")
            supplied = json.loads(program["stdin"])["problems"]
            expected_tasks = {task_id for task_id, task in tasks.items() if task["split"] == evaluation["split"]}
            require({item["taskId"] for item in supplied} == expected_tasks, "EVALUATION_SPLIT_CONTENT_MISMATCH")
            require({item["taskId"] for item in evaluation["checks"]} == expected_tasks, "ORIGINAL_CHECK_TASK_COVERAGE_MISMATCH")
            for check in evaluation["checks"]:
                require(check["allocationRef"] == tasks[check["taskId"]]["allocationRef"] and check["check"]["feasible"], "RECORDED_ORIGINAL_FEASIBILITY_CHECK_FAILED")
            receipts.append({"sandbox_id": evaluation["sandboxId"], "split": evaluation["split"], "candidate_sha256": evaluation["candidateSha256"],
                             "recorded_original_checks": evaluation["checks"], "guest_executed": False})
        return {"qualification": "MATCHED_ORIGINAL_OWNER_RECEIPTS_NOT_REEXECUTED_EVALUATOR", "nativeModelRef": upstream["nativeModelRef"],
                "optimizerCommit": pin["commit"], "sdkVersion": pin["modalVersion"], "evaluations": receipts}

    def models(self, final, initial, runs, deliveries, cases):
        journal = self.load("model-journal.json")
        unique(journal, lambda row: row["ordinal"], "model-ordinal")
        initial_attempt_ids = {row["id"] for row in initial["llm_usage_attempts"]}
        attempts = [row for row in final["llm_usage_attempts"] if row["id"] not in initial_attempt_ids]
        require(len(attempts) == len(journal) and len(journal) > 0, "MODEL_ADAPTER_ATTEMPT_POPULATION_MISMATCH")
        calls = row_map(final["llm_calls"])
        seen, output = set(), []
        for record in journal:
            require(record["runId"] is None and record["ownerAttemptId"] is None, "ACCOUNTING_OWNER_LEAKED_TO_CUSTOM_ADAPTER")
            require(all(record[field] is None for field in ("inputTokens", "outputTokens", "moneyUsd")), "INVENTED_MODEL_USAGE")
            run_id = cases[record["phase"]]["runId"]
            run = runs[run_id]
            require(record["traceId"] == run["correlation_id"] and record["tenantId"] == run["tenant_id"], "MODEL_TRACE_OWNER_MISMATCH")
            require(record.get("harnessRunId") == run_id and record.get("harnessJobId") == run["job_id"], "HARNESS_ACCEPTED_CONTEXT_MISMATCH")
            candidates = [row for row in attempts if row["id"] not in seen and row["trace_id"] == record["traceId"]
                          and instant(row["accepted_at"]) <= instant(record["acceptedAt"])
                          and row["settled_at"] and instant(record["acceptedAt"]) <= instant(row["settled_at"])]
            require(len(candidates) == 1, "MODEL_ADAPTER_INTERVAL_NOT_UNIQUE")
            attempt = candidates[0]
            seen.add(attempt["id"])
            require(attempt["run_id"] == run_id and attempt["work_id"] is None and attempt["provider"] == "native-budget-proposal"
                    and attempt["boundary"] == "CUSTOM_ADAPTER_DELIVERY_UNKNOWN", "MODEL_ATTEMPT_BOUNDARY_MISMATCH")
            claim = [row for row in deliveries.values() if row["job_id"] == run["job_id"]
                     and row["claim_token"] == attempt["owner_attempt_id"] and row["tenant_id"] == run["tenant_id"]]
            require(len(claim) == 1, "MODEL_ACTUAL_CLAIM_OWNER_MISMATCH")
            require(all(attempt[field] is None for field in ("input_tokens", "output_tokens", "money_usd", "provider_request_id")), "MODEL_UNKNOWN_USAGE_CHANGED")
            require(attempt["disposition"] == "COMPLETED", "MODEL_ADAPTER_RESULT_NOT_COMPLETED")
            facts = [row for row in final["llm_usage_settlements"] if row["attempt_id"] == attempt["id"]]
            require(len(facts) == 1, "MODEL_SETTLEMENT_POPULATION_MISMATCH")
            fact = facts[0]
            require(fact["disposition"] == "COMPLETED" and all(fact[field] is None for field in
                    ("input_tokens", "output_tokens", "money_usd", "provider_request_id")), "MODEL_SETTLEMENT_INVENTED_USAGE")
            body = {"disposition": fact["disposition"], "inputTokens": fact["input_tokens"], "outputTokens": fact["output_tokens"],
                    "moneyUsd": fact["money_usd"], "providerRequestId": fact["provider_request_id"], "evidence": fact["evidence"]}
            require(digest(body) == fact["evidence_hash"], "MODEL_EVIDENCE_HASH_MISMATCH")
            call = calls[attempt["call_id"]]
            require(call["status"] == "completed" and call["detail"]["accountingAttemptId"] == attempt["id"]
                    and call["input_tokens"] is None and call["output_tokens"] is None, "LOGICAL_UNKNOWN_USAGE_MISMATCH")
            output.append({"unit": "tokens", "debit_id": attempt["id"], "run_id": run_id, "attempt_id": attempt["id"], "provider": attempt["provider"],
                           "accepted_day": day(attempt["accepted_day"]), "cap": attempt["applicable_token_cap"], "submissions": None,
                           "input_tokens": None, "output_tokens": None, "money_usd": None, "state": attempt["disposition"],
                           "qualification": "CUSTOM_ADAPTER_DELIVERY_UNKNOWN_AND_USAGE_UNKNOWN"})
        require(len(seen) == len(attempts), "UNMATCHED_MODEL_ATTEMPT")
        daily_expected = defaultdict(lambda: {"completed_tokens": 0, "completed_unknown": 0, "completed_calls": 0})
        for call in calls.values():
            if call["status"] != "completed":
                continue
            expected = daily_expected[(call["tenant_id"], day(call["created_at"]))]
            known = call["input_tokens"] is not None and call["output_tokens"] is not None
            expected["completed_tokens"] += int(call["input_tokens"]) + int(call["output_tokens"]) if known else 0
            expected["completed_unknown"] += not known
            expected["completed_calls"] += 1
        for row in final["llm_usage_daily"]:
            key = (row["tenant_id"], day(row["accepted_day"]))
            expected = daily_expected.pop(key, {"completed_tokens": 0, "completed_unknown": 0, "completed_calls": 0})
            require(all(int(row[field]) == expected[field] for field in expected), "LLM_DAILY_PROJECTION_MISMATCH")
        require(not daily_expected, "LLM_DAILY_PROJECTION_ROW_MISSING")
        return {"adapterCalls": len(journal), "physicalAttemptRows": len(attempts), "settlementRows": len(attempts),
                "inputTokens": None, "outputTokens": None, "actualMoneyUsd": None, "hiddenProviderAttempts": "UNKNOWN"}, output


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    source = args.directory.resolve()
    output = (args.output or source / "independent-reconciliation").resolve()
    require(output != source, "OUTPUT_MUST_NOT_REPLACE_RAW_EVIDENCE")
    output.mkdir(parents=True, exist_ok=False)
    verifier = Reconciler(source, output, Path(__file__).resolve().parents[2])
    try:
        counts = verifier.run()
    except Exception as error:
        verifier.save("result.json", {"schema": "finnor.independent-native-shinka-reconciliation.v1", "status": "FAIL",
                      "error": str(error), "inputSha256": verifier.inputs,
                      "reconcilerSha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest()})
        print(json.dumps({"status": "FAIL", "error": str(error)}))
        raise SystemExit(1)
    print(json.dumps({"status": "PASS", "counts": counts}, indent=2))


if __name__ == "__main__":
    main()
