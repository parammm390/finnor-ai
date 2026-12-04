"""Frozen classification-only rule shared by both K01–K11 replay revisions.

A pending action with no rejection audit after transport timeout is unresolved,
not an independently observed wrong terminal result. Preserve every raw field,
timing and original category alongside the reconciled outcome. Never promote an
unverified item to a success.
"""
GRADING_VERSION = "k01-k11-outcome-reconciliation-v1"


def timed_out_action_without_terminal_result(row):
    observed = row.get("observed")
    if not isinstance(observed, dict):
        return False
    observed_at, deadline_at = row.get("terminalAtMs"), row.get("deadlineAtMs")
    if not isinstance(observed_at, (int, float)) or not isinstance(deadline_at, (int, float)):
        return False
    return (
        row.get("outcome") == "incorrect"
        and row.get("workClass") == "signed_action_reject"
        and row.get("oracle") == "independent_sql_action_status_and_one_exact_actor_reason_audit"
        and row.get("failure") == "action_end_result_mismatch"
        and row.get("expiredByTransport") is True
        and row.get("statusCode") is None
        and row.get("acceptedAtMs") is None
        and row.get("verifiedAtMs") is None
        and observed.get("status") == "pending"
        and observed.get("auditCount") == 0
        and observed.get("businessEffectId") is None
        and observed.get("actorMatches") is False
        and observed.get("reasonMatches") is False
        and observed_at >= deadline_at
    )


def grade(row):
    corrected = timed_out_action_without_terminal_result(row)
    return {
        **row,
        "rawOutcome": row["outcome"],
        "outcome": "unfinished" if corrected else row["outcome"],
        "gradingVersion": GRADING_VERSION,
        "gradingReason": (
            "transport_timeout; independent_read_observed_pending_with_zero_"
            "rejection_audits; no_verified_terminal_business_result"
            if corrected else "raw_classification_retained"
        ),
    }
