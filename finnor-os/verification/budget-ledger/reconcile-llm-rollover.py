#!/usr/bin/env python3
"""Reconcile the controlled rollover cut from HTTP evidence and raw SQL rows.

This checker imports no production accounting or test assertion code. Logical
completion days, physical admission days, tokens and actual money are distinct.
The prior-day admission clock is a fixture, not real-time midnight passage.
"""
import argparse
import copy
import csv
import datetime as dt
import hashlib
import json
from pathlib import Path


STAGES = [
    "after-reservation-before-response", "after-unknown-completion",
    "after-nonurgent-refusal", "after-urgent-completion",
    "after-provider-readback-before-settlement", "after-late-settlement",
    "after-resumed-nonurgent-completion",
]
IDENTITY = ["id", "tenant_id", "call_id", "attempt_ordinal", "work_id", "run_id",
            "invocation_run_id", "owner_attempt_id", "domain_action_id", "trace_id",
            "accepted_at", "accepted_day", "applicable_token_cap", "urgent",
            "purpose", "provider", "model", "boundary"]


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def timestamp(value):
    return dt.datetime.fromisoformat(value.replace("Z", "+00:00"))


def integer(value):
    return None if value is None else int(value)


def reconcile(case, wire, handler, snapshots):
    errors, ledger = [], []

    def check(condition, reason):
        if not condition:
            errors.append(reason)

    tenant, variant = case["tenantId"], case["variant"]
    first_id, first_call = case["firstAttemptId"], case["firstLogicalCallId"]
    check(case["applicableTokenCap"] == 50, "FIXED_CAP_CHANGED")
    check(case["directUnselectedNegativeSubcaseExcluded"] is True, "DIRECT_PRIMITIVE_CUT_INCLUDED")
    check(case["acceptedDay"] == (dt.date.fromisoformat(case["completionDay"]) - dt.timedelta(days=1)).isoformat(), "ADMISSION_IS_NOT_PREVIOUS_UTC_DAY")
    check(case["acceptedAt"][:10] == case["acceptedDay"], "ACCEPTED_TIMESTAMP_DAY_MISMATCH")
    check([s["stage"] for s in snapshots] == STAGES, "SNAPSHOT_COVERAGE_OR_ORDER")
    if len(snapshots) != len(STAGES):
        return {"variant": variant, "status": "FAIL", "errors": errors}, ledger
    cuts = {s["stage"]: s["tables"] for s in snapshots}
    for previous, current in zip(snapshots, snapshots[1:]):
        check(timestamp(previous["observed_at"]) <= timestamp(current["observed_at"]), "NONMONOTONIC_DATABASE_OBSERVATION")
    identities = {}
    for snap in snapshots:
        check(snap["database_role"] == "finnor_app", "NON_APPLICATION_DATABASE_ROLE")
        tables = snap["tables"]
        for rows in tables.values():
            check(all(row["tenant_id"] == tenant for row in rows), "CROSS_TENANT_ROW")
        caps = tables["tenant_llm_budgets"]
        check(len(caps) == 1 and int(caps[0]["daily_token_budget"]) == 50, "CAP_NOT_HELD")
        for attempt in tables["llm_usage_attempts"]:
            identity = {k: attempt[k] for k in IDENTITY}
            check(attempt["id"] not in identities or identities[attempt["id"]] == identity, "PHYSICAL_BINDING_CHANGED")
            identities[attempt["id"]] = identity
        # Independently derive every projection row from the logical history.
        expected = {}
        for call in tables["llm_calls"]:
            if call["status"] != "completed":
                continue
            day = timestamp(call["created_at"]).astimezone(dt.timezone.utc).date().isoformat()
            balance = expected.setdefault(day, [0, 0, 0])
            i, o = integer(call["input_tokens"]), integer(call["output_tokens"])
            balance[0] += i + o if i is not None and o is not None else 0
            balance[1] += int(i is None or o is None)
            balance[2] += 1
        actual = {r["accepted_day"][:10]: [int(r[k]) for k in ("completed_tokens", "completed_unknown", "completed_calls")]
                  for r in tables["llm_usage_daily"]}
        for day in set(expected) | set(actual):
            check(expected.get(day, [0, 0, 0]) == actual.get(day, [0, 0, 0]), "LOGICAL_DAILY_PROJECTION_MISMATCH:" + snap["stage"])
        check(actual.get(case["acceptedDay"], [0, 0, 0]) == [0, 0, 0], "PHYSICAL_DAY_WRONGLY_CHARGED_TO_LOGICAL_POLICY")

    posts = [w for w in wire if w["method"] == "POST"]
    gets = [w for w in wire if w["method"] == "GET"]
    check(len(wire) == 4 and len(posts) == 3 and len(gets) == 1, "WIRE_ATTEMPT_OR_READBACK_COVERAGE")
    check([w["ordinal"] for w in wire] == list(range(len(wire))), "WIRE_ORDINAL_COVERAGE")
    check(all(w["responseStatus"] == 200 for w in wire), "PROVIDER_RESPONSE_FAILURE")
    check(all(w["path"] == "/v1/chat/completions" for w in posts), "MODEL_PROVIDER_PATH_CHANGED")
    check(len({p["providerRequestId"] for p in posts}) == len(posts), "PROVIDER_REQUEST_ID_REUSED")
    if len(posts) != 3 or len(gets) != 1:
        return {"variant": variant, "status": "FAIL", "errors": errors}, ledger
    readback = gets[0]["responseBody"]
    check(gets[0]["path"] == "/v1/usage/" + posts[0]["providerRequestId"], "READBACK_PATH_BINDING")
    check(readback["request_id"] == posts[0]["providerRequestId"] == case["unknownProviderRequestId"], "READBACK_REQUEST_ID_BINDING")
    check(readback["usage"] == {"prompt_tokens": 12, "completion_tokens": 6}, "FINITE_LATE_USAGE_CHANGED")
    check(readback["charge_usd"] is None, "INVENTED_PROVIDER_CHARGE")
    check(posts[0]["responseBody"]["usage"] == {"prompt_tokens": None, "completion_tokens": None}, "INITIAL_USAGE_WAS_NOT_UNKNOWN")
    check(all(p["responseBody"]["usage"] == {"prompt_tokens": 2, "completion_tokens": 1} for p in posts[1:]), "ORDINARY_PROVIDER_USAGE_CHANGED")
    check(timestamp(posts[0]["respondedAt"]) < timestamp(gets[0]["receivedAt"]), "LATE_USAGE_NOT_LATER")

    entries = [h for h in handler if h["event"] == "complete-enter"]
    returns = [h for h in handler if h["event"] == "complete-return"]
    refusals = [h for h in handler if h["event"] == "complete-refusal"]
    check([h["invocation"] for h in entries] == ["prior-day-unknown", "unknown-gate-refusal", "urgent-bypass", "resumed-nonurgent"], "HANDLER_OFFER_COVERAGE")
    check(len(returns) == 3 and all(h["result"] == "ok" for h in returns), "LEGITIMATE_HANDLER_RESULTS")
    check(len(refusals) == 1 and refusals[0]["name"] == "LLMBudgetUnknownUsageError", "UNKNOWN_REFUSAL_NOT_OBSERVED")
    check([h["urgent"] for h in entries] == [False, False, True, False], "URGENCY_POLICY_CHANGED")
    entered = {h["invocation"]: h for h in entries}
    for result in returns:
        start = entered[result["invocation"]]
        check(0 <= (timestamp(result["at"]) - timestamp(start["at"])).total_seconds() < 10, "HANDLER_DEADLINE_MISSED")
        if result["invocation"] == "prior-day-unknown":
            check(start["deadlineAt"] == case["originalDeadlineAt"] and timestamp(result["at"]).timestamp() * 1000 < case["originalDeadlineAt"], "ORIGINAL_DEADLINE_NOT_HELD")

    counts = [(1, 0, 0), (1, 1, 0), (1, 1, 0), (2, 2, 3), (2, 2, 3), (2, 2, 21), (3, 3, 24)]
    initial_logical_time = None
    for stage, (attempts_count, completed_count, tokens) in zip(STAGES, counts):
        tables = cuts[stage]
        attempts = tables["llm_usage_attempts"]
        completed = [c for c in tables["llm_calls"] if c["status"] == "completed"]
        check(len(attempts) == attempts_count and len(completed) == completed_count, "ATTEMPT_OR_LOGICAL_COUNT:" + stage)
        projection = next((r for r in tables["llm_usage_daily"] if r["accepted_day"][:10] == case["completionDay"]), {})
        check(int(projection.get("completed_tokens", 0)) == tokens, "COMPLETION_DAY_TOKEN_TOTAL:" + stage)
        expected_unknown = 1 if stage in STAGES[1:5] else 0
        check(int(projection.get("completed_unknown", 0)) == expected_unknown, "UNKNOWN_GATE_STATE:" + stage)
        first = next(a for a in attempts if a["id"] == first_id)
        check(first["accepted_at"] == case["acceptedAt"] and int(first["applicable_token_cap"]) == 50, "ORIGINAL_ADMISSION_BINDING")
        check(first["money_usd"] is None, "ACTUAL_MONEY_WITHOUT_RECEIPT")
        if stage in STAGES[:5]:
            check(first["input_tokens"] is None and first["output_tokens"] is None, "UNKNOWN_USAGE_RELEASED_EARLY")
        if stage == STAGES[0] or variant == "settlement-fallback" and stage in STAGES[1:5]:
            check(first["disposition"] == "RESERVED", "PRE_EVIDENCE_HOLD_LOST")
        elif stage in STAGES[1:5]:
            check(first["disposition"] == "COMPLETED", "UNKNOWN_COMPLETION_RECEIPT_LOST")
        if completed_count:
            logical = next(c for c in completed if c["id"] == first_call)
            initial_logical_time = initial_logical_time or logical["created_at"]
            check(logical["created_at"] == initial_logical_time and logical["created_at"][:10] == case["completionDay"], "LOGICAL_COMPLETION_TIME_CHANGED")
            check(logical["detail"]["accountingAttemptId"] == first_id, "SELECTED_ATTEMPT_BINDING")
            if variant == "settlement-fallback":
                check(logical["detail"].get("settlementPending") is True, "FAILED_SETTLEMENT_FALLBACK_RECEIPT_MISSING")
    check(cuts[STAGES[3]] == cuts[STAGES[4]], "READBACK_ALONE_CHANGED_ACCOUNTING")
    final = cuts[STAGES[-1]]
    final_attempts = final["llm_usage_attempts"]
    invocations = {r["id"]: r for r in final["llm_invocation_runs"]}
    completed = {c["id"]: c for c in final["llm_calls"] if c["status"] == "completed"}
    provider = {p["providerRequestId"]: p for p in posts}
    check(len(invocations) == 3 and len(final_attempts) == 3, "INVOCATION_ATTEMPT_COVERAGE")
    check({a["provider_request_id"] for a in final_attempts} == set(provider), "PROVIDER_TO_PHYSICAL_BIJECTION")
    late = [s for s in final["llm_usage_settlements"] if s["evidence_key"] == "provider-late-usage"]
    check(len(late) == 1 and late[0]["attempt_id"] == first_id and late[0]["evidence"].get("providerReadback") == readback, "LATE_RECEIPT_NOT_BOUND_TO_ORIGINAL_ATTEMPT")
    expected_settlements = 3 if variant == "settlement-fallback" else 4
    check(len(final["llm_usage_settlements"]) == expected_settlements, "SETTLEMENT_WORK_COVERAGE")
    for observation in final["llm_usage_settlements"]:
        body = {"disposition": observation["disposition"], "inputTokens": integer(observation["input_tokens"]),
                "outputTokens": integer(observation["output_tokens"]), "moneyUsd": observation["money_usd"],
                "providerRequestId": observation["provider_request_id"], "evidence": observation["evidence"]}
        check(hashlib.sha256(canonical(body).encode()).hexdigest() == observation["evidence_hash"], "SETTLEMENT_EVIDENCE_HASH")
    for attempt in final_attempts:
        logical, owner = completed.get(attempt["call_id"]), invocations.get(attempt["invocation_run_id"])
        observed = provider.get(attempt["provider_request_id"])
        check(logical is not None and owner is not None and observed is not None, "UNJOINED_PHYSICAL_ATTEMPT")
        if logical is None or owner is None or observed is None:
            continue
        usage = readback["usage"] if attempt["id"] == first_id else observed["responseBody"]["usage"]
        check(attempt["run_id"] == owner["id"] == attempt["call_id"] and attempt["work_id"] is None, "INVOCATION_OWNER_BINDING")
        check(owner["accepted_at"] == attempt["accepted_at"] and int(owner["applicable_token_cap"]) == 50, "INVOCATION_POLICY_BINDING")
        check(attempt["disposition"] == "COMPLETED" and attempt["boundary"] == "NATIVE_TRANSPORT" and int(attempt["attempt_ordinal"]) == 1, "PHYSICAL_ATTEMPT_KIND")
        check(logical["detail"]["accountingAttemptId"] == attempt["id"], "LOGICAL_PHYSICAL_BIJECTION")
        check(integer(attempt["input_tokens"]) == integer(logical["input_tokens"]) == usage["prompt_tokens"], "INPUT_TOKEN_EVIDENCE_MISMATCH")
        check(integer(attempt["output_tokens"]) == integer(logical["output_tokens"]) == usage["completion_tokens"], "OUTPUT_TOKEN_EVIDENCE_MISMATCH")
        check(attempt["money_usd"] is None, "ACTUAL_MONEY_WITHOUT_PROVIDER_EVIDENCE")
        ledger.append({"scope": "llm-rollover-" + variant, "unit": "tokens", "debit_id": attempt["id"], "attempt_id": attempt["id"],
                       "tenant_id": tenant, "owner_id": owner["id"], "owner_kind": "llm_invocation_run",
                       "accepted_day": attempt["accepted_day"][:10], "completion_day": logical["created_at"][:10],
                       "cap": attempt["applicable_token_cap"], "provider": attempt["provider"], "input_tokens": attempt["input_tokens"],
                       "output_tokens": attempt["output_tokens"], "submissions": None, "money_usd": None,
                       "state": attempt["disposition"], "evidence_id": attempt["provider_request_id"],
                       "qualification": "CONTROLLED_HTTP_EVIDENCE_AND_APP_ROLE_ROWS; PRIOR_DAY_ADMISSION_CLOCK_FIXTURE"})
    return {"variant": variant, "status": "FAIL" if errors else "PASS", "errors": errors,
            "counts": {"modelDispatches": len(posts), "usageReadbacks": len(gets), "offeredHandlerCalls": len(entries),
                       "legitimateHandlerResults": len(returns), "unknownUsageRefusals": len(refusals),
                       "inputTokens": sum(int(r["input_tokens"]) for r in ledger), "outputTokens": sum(int(r["output_tokens"]) for r in ledger),
                       "settlementObservations": len(final["llm_usage_settlements"]), "moneyUnknownAttempts": len(ledger)}}, ledger


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("input", type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=False)
    cases, ledgers, hashes, finite = [], [], {}, []
    for variant in ("normal", "settlement-fallback"):
        names = ("case", "provider-journal", "handler-journal", "snapshots")
        values = []
        for name in names:
            path = args.input / variant / (name + ".json")
            raw = path.read_bytes()
            hashes[str(Path(variant) / path.name)] = hashlib.sha256(raw).hexdigest()
            values.append(json.loads(raw))
        result, ledger = reconcile(*values)
        cases.append(result)
        ledgers.extend(ledger)
        if result["status"] == "PASS":
            # Finite counterexamples mutate memory only. Original receipts remain
            # unchanged and every mutated cut must fail independent reconciliation.
            for name in ("duplicate-wire", "invented-charge", "wrong-late-tokens", "lost-unknown-gate", "changed-accepted-day"):
                bad = copy.deepcopy(values)
                if name == "duplicate-wire": bad[1].append(copy.deepcopy(bad[1][0]))
                elif name == "invented-charge": bad[3][-1]["tables"]["llm_usage_attempts"][0]["money_usd"] = "0.000000000000"
                elif name == "wrong-late-tokens": next(w for w in bad[1] if w["method"] == "GET")["responseBody"]["usage"]["prompt_tokens"] += 1
                elif name == "lost-unknown-gate": bad[3][1]["tables"]["llm_usage_daily"][0]["completed_unknown"] = "0"
                else: bad[3][-1]["tables"]["llm_usage_attempts"][0]["accepted_day"] = "2000-01-01"
                failed, _ = reconcile(*bad)
                finite.append({"variant": variant, "counterexample": name, "detected": failed["status"] == "FAIL"})
    status = "PASS" if all(c["status"] == "PASS" for c in cases) and len(finite) == 10 and all(c["detected"] for c in finite) else "FAIL"
    result = {"schema": "finnor.llm-rollover-independent-reconciliation.v1", "status": status, "cases": cases,
              "counterexamples": finite, "inputSha256": hashes, "checkerSha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
              "qualification": "Controlled prior-day admission cut through real routed complete(), HTTP transport and app-role PostgreSQL. No live billing or real-time midnight passage. No production accounting imports."}
    (args.output / "reconciliation.json").write_text(json.dumps(result, indent=2) + "\n")
    with (args.output / "debit-ledger.csv").open("w", newline="") as file:
        writer = csv.DictWriter(file, fieldnames=list(ledgers[0]) if ledgers else ["scope"])
        writer.writeheader()
        writer.writerows(ledgers)
    print(json.dumps({"status": status, "cases": cases, "counterexamplesDetected": sum(x["detected"] for x in finite)}, indent=2))
    raise SystemExit(0 if status == "PASS" else 1)


if __name__ == "__main__":
    main()
