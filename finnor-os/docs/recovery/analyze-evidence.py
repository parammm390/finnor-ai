#!/usr/bin/env python3
"""Analyze ONE completed current cohort, never pooled or reconstructed records.

Run only after the rehearsal controller has finished and released the workspace:
  python3 docs/recovery/analyze-evidence.py
  python3 docs/recovery/analyze-evidence.py --report <recovery-report.json> --output <directory>

Requires Python 3.10+ and matplotlib for standalone PNG/SVG figures. Statistics
and CSVs use the standard library. Every percentile uses the nearest-rank rule
used by the rehearsal: sorted_values[ceil(n*p)-1]. The ratio of method p95s is
reported separately from the distribution of within-pair speedup ratios.

This checks consistency of recorded evidence and all 40 endpoint records. It
does not rerun the restoration, authenticate an independently trusted signer, or
verify the retained database and receipt source bytes. Use verify-evidence.mjs
for those separate offline signature/source/readiness checks. No lost or earlier
cohort is an input to this tool.
"""
from __future__ import annotations

import argparse
import csv
from datetime import datetime, timezone
import hashlib
import json
import math
from pathlib import Path
import re
import statistics
import sys


HERE = Path(__file__).resolve().parent
METHODS = ("logical", "prepared-image")
LABELS = {"logical": "Logical restore", "prepared-image": "Prepared image"}
COLORS = {"logical": "#174A72", "prepared-image": "#008577"}
CLASSES = {"REALTIME", "INTERACTIVE", "BACKGROUND", "HEAVY"}
PHASES = {
    "sourceVerificationMs": "Source verification",
    "fenceMs": "Ownership fence",
    "emptyTargetProvisionMs": "Target provisioning / image restore",
    "schemaAndDataRestoreMs": "Schema and data restore",
    "independentDatabaseVerificationMs": "Independent database check",
    "freshSecretsReceiptsRuntimeAndEmployeeMs": "Secrets, receipts, runtime and employee",
    "unattributedInsideEndpointMs": "Other time inside endpoint",
}
EMPLOYEE_CHECKS = {
    "original-pre-loss-session-survived", "incorrect-password-denied",
    "actual-password-sign-in-and-tenant-resolution", "original-employee-conversation-relationship",
    "authorized-original-Work-input-identity-and-deadline", "historical-citation-and-current-version-kept-distinct",
    "same-tenant-unrelated-employee-denied", "two-exact-artifact-byte-hashes",
    "cross-tenant-artifact-denial", "tampered-signature-denied",
}


class EvidenceError(ValueError):
    pass


def require(condition: bool, message: str) -> None:
    if not condition:
        raise EvidenceError(message)


def finite(value: object, label: str, *, positive: bool = False) -> float:
    require(isinstance(value, (int, float)) and not isinstance(value, bool), f"{label}: numeric value required")
    number = float(value)
    require(math.isfinite(number) and (number > 0 if positive else number >= 0), f"{label}: invalid elapsed/count value")
    return number


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def unique_object(pairs: list[tuple[str, object]]) -> dict:
    result = {}
    for key, value in pairs:
        require(key not in result, f"Duplicate JSON property: {key}")
        result[key] = value
    return result


def read_json(path: Path) -> tuple[dict, str]:
    raw = path.read_bytes()
    def bad_constant(value: str):
        raise EvidenceError(f"Non-finite JSON constant in {path.name}: {value}")
    value = json.loads(raw, object_pairs_hook=unique_object, parse_constant=bad_constant)
    require(isinstance(value, dict), f"{path.name}: JSON object required")
    return value, sha256(raw)


def epoch_ms(value: str) -> int:
    """Match Date.parse's millisecond truncation without float timestamp rounding."""
    instant = datetime.fromisoformat(value.replace("Z", "+00:00"))
    require(instant.tzinfo is not None, "Recovery times must include a timezone")
    delta = instant.astimezone(timezone.utc) - datetime(1970, 1, 1, tzinfo=timezone.utc)
    return delta.days * 86_400_000 + delta.seconds * 1000 + delta.microseconds // 1000


def nearest_rank(values: list[float], probability: float) -> float:
    require(bool(values) and 0 < probability <= 1, "Invalid percentile input")
    return sorted(values)[math.ceil(len(values) * probability) - 1]


def describe(values: list[float]) -> dict:
    return {"count": len(values), "minimum": min(values), "maximum": max(values),
            "mean": statistics.fmean(values), "p50": nearest_rank(values, .50),
            "p95": nearest_rank(values, .95), "sampleStandardDeviation": statistics.stdev(values) if len(values) > 1 else 0.0,
            "p95OrderStatisticRank": math.ceil(len(values) * .95)}


def close_number(actual: object, expected: float, label: str) -> None:
    require(math.isclose(finite(actual, label), expected, rel_tol=1e-12, abs_tol=1e-6), f"{label}: disagrees with raw trials")


def index_by(rows: list[dict], key: str, label: str) -> dict:
    require(isinstance(rows, list), f"{label}: array required")
    indexed = {row[key]: row for row in rows}
    require(len(indexed) == len(rows), f"{label}: duplicate {key}")
    return indexed


def verify_workers(workers: dict, report: dict, trial_id: str) -> None:
    require(workers["status"] == "PASS", f"{trial_id}: worker gate failed")
    jobs = index_by(report["reconciliation"]["acknowledgedThroughCut"]["pendingJobs"], "workloadClass", "source jobs")
    require(set(jobs) == CLASSES, "Source does not declare all four classes")
    require(index_by(workers["classes"], "workloadClass", trial_id + " jobs") == jobs, f"{trial_id}: original jobs changed")
    runtimes = index_by(workers["runtimes"], "workloadClass", trial_id + " runtimes")
    require(set(runtimes) == CLASSES, f"{trial_id}: not four class processes")
    require(len({runtime["processId"] for runtime in runtimes.values()}) == 4, f"{trial_id}: reused worker process")
    for klass, runtime in runtimes.items():
        require(runtime["jobId"] == jobs[klass]["id"] and runtime["jobType"] == jobs[klass]["type"], f"{trial_id}: worker/job identity differs")
        require(runtime["secretProvider"]["provider"] == "aws-secrets-manager" and runtime["secretProvider"]["loaded"] is True,
                f"{trial_id}: class did not load managed secrets")
        require(runtime["inheritedMappedValuesAbsent"] is True, f"{trial_id}: inherited secret values")
        require(runtime["databaseIdentity"] == {"role": "finnor_worker", "database": report["backup"]["recoveryPoint"]["database"]},
                f"{trial_id}: unexpected worker database identity")
    require(len(workers["liveChecks"]) >= 4, f"{trial_id}: missing admission/after-admission liveness checks")
    for live in workers["liveChecks"]:
        observations = index_by(live["processes"], "workloadClass", trial_id + " liveness")
        require(set(observations) == CLASSES, f"{trial_id}: incomplete live classes")
        for klass, observation in observations.items():
            require(observation["processId"] == runtimes[klass]["processId"] and observation["jobId"] == jobs[klass]["id"]
                    and observation["jobStatus"] == "completed", f"{trial_id}: changed/dead/uncompleted class runtime")
    require(workers["originalDeadline"] == report["reconciliation"]["originalWork"]["deadlineAt"], f"{trial_id}: deadline changed")
    cleanup = workers["cleanup"]
    require(cleanup["status"] == "PASS" and cleanup["allChildrenExited"] is True, f"{trial_id}: worker cleanup failed")
    exited = index_by(cleanup["processes"], "workloadClass", trial_id + " exited workers")
    require(set(exited) == CLASSES, f"{trial_id}: incomplete cleanup records")
    for klass, process in exited.items():
        require(process["processId"] == runtimes[klass]["processId"] and process["exitCode"] == 0 and process["signal"] is None,
                f"{trial_id}: worker did not exit cleanly")


def verify_trial(trial: dict, report: dict, directory: Path, input_files: list[dict]) -> dict:
    trial_id = trial["id"]
    require(re.fullmatch(r"(?:logical|prepared-image)-[0-9]{2}", trial_id) is not None, "Unexpected trial filename")
    require(trial["status"] == "PASS", f"{trial_id}: trial did not pass")
    elapsed = finite(trial["elapsedMs"], trial_id + " elapsedMs", positive=True)
    require(trial["dumpSha256"] == report["backup"]["dumpSha256"], f"{trial_id}: recovery point differs")
    require(trial["resources"] == report["resources"], f"{trial_id}: configured resources differ")
    require(trial["bundle"] == report["bundle"], f"{trial_id}: authenticated bundle selection differs")
    require(trial["runtimeRoles"] == report["originalRuntimeRoles"], f"{trial_id}: runtime role posture differs")
    reconciliation = report["reconciliation"]
    require(trial["database"]["verifiedTables"] == reconciliation["allTables"], f"{trial_id}: table reconciliation differs")
    require(trial["database"]["verifiedRows"] == reconciliation["allRows"], f"{trial_id}: row reconciliation differs")
    for field in ("verifiedForeignKeys", "verifiedSequences"):
        finite(trial["database"][field], trial_id + " " + field)
    runtime = trial["runtime"]
    sidecar, sidecar_sha = read_json(directory / (trial_id + ".json"))
    require(sidecar == runtime, f"{trial_id}: runtime sidecar differs from report")
    input_files.append({"path": trial_id + ".json", "sha256": sidecar_sha})
    require(runtime["status"] == "PASS" and runtime["nodeEnvironment"] == "production", f"{trial_id}: runtime not verified in production mode")
    require(runtime["secrets"]["provider"] == "aws-secrets-manager" and runtime["secrets"]["loaded"] is True,
            f"{trial_id}: managed-secret startup missing")
    employee = runtime["employee"]
    require(employee["status"] == "PASS" and EMPLOYEE_CHECKS <= set(employee["checks"]), f"{trial_id}: employee acceptance incomplete")
    original = employee["originalSession"]
    require(original["status"] == "PASS", f"{trial_id}: original session failed")
    for key in ("tokenSha256", "subjectId", "tenantId", "sessionId", "expiresAt"):
        require(original[key] == report["identityProvider"]["originalSession"][key], f"{trial_id}: original session {key} changed")
    browser = runtime["browser"]
    require(browser["status"] == "PASS" and browser["frontendMode"] == "start", f"{trial_id}: missing production browser journey")
    for key in ("restoredSessionAfterReload", "freshFrontendProcess", "freshBrowserContext", "privateWritableFrontendCopy",
                "copiedArtifactVerifiedBeforeStart", "commonArtifactUnchangedAfterOperation", "independentIdentityProvider"):
        require(browser[key] is True, f"{trial_id}: browser gate {key} failed")
    require(browser["productionBuild"]["artifact"] == report["frontendPreparation"]["artifact"]
            and browser["productionBuild"]["buildId"] == report["frontendPreparation"]["buildId"], f"{trial_id}: frontend artifact changed")
    expected_downloads = [{key: artifact[key] for key in ("versionId", "sha256", "sizeBytes")} for artifact in reconciliation["artifactVersions"]]
    require(len(expected_downloads) == 2 and len({item["versionId"] for item in expected_downloads}) == 2, "Expected two exact source versions")
    require(sorted(browser["downloads"], key=lambda item: item["versionId"]) == sorted(expected_downloads, key=lambda item: item["versionId"]),
            f"{trial_id}: exact browser downloads differ")
    require(browser["productResponses"] and all(response["status"] < 500 for response in browser["productResponses"]),
            f"{trial_id}: product API 5xx")
    browser_sidecar, browser_sha = read_json(directory / (trial_id + "-browser") / "employee-browser.json")
    # productResponses can grow while the live callback holds the browser. Match
    # the durable acceptance fields, rather than falsely requiring equal lengths.
    for key in ("status", "downloads", "productionBuild", "frontendMode", "restoredSessionAfterReload"):
        require(browser_sidecar[key] == browser[key], f"{trial_id}: browser sidecar {key} differs")
    input_files.append({"path": trial_id + "-browser/employee-browser.json", "sha256": browser_sha})
    receipts = runtime["receipts"]
    require(receipts == trial["receipts"] and receipts["status"] == "PASS", f"{trial_id}: receipt gate failed")
    require(receipts["exactReceipts"] == len(reconciliation["receipts"]["references"])
            and receipts["checkpoint"] == reconciliation["receipts"]["checkpoint"]["checkpointDigest"], f"{trial_id}: protected checkpoint differs")
    require(receipts["sealedContentVerified"] is True and receipts["independentWitnessVerified"] is True, f"{trial_id}: sealed/witness gate missing")
    verify_workers(runtime["workers"], report, trial_id)
    traffic = trial["traffic"]
    for key, expected in {"closedIngressStatus": 503, "authenticatedWorkThroughOpenedIngressStatus": 200, "unauthenticatedIngressStatus": 401}.items():
        require(traffic[key] == expected, f"{trial_id}: ingress {key} differs")
    require(traffic["readinessRecordedAfterVerification"] is True and traffic["servingProcessesAliveAtVerifiedEndpoint"] is True,
            f"{trial_id}: live admission evidence missing")
    require(runtime["trafficVerification"]["fourWorkerProcessesAliveAfterTrafficProbe"] is True, f"{trial_id}: post-admission workers missing")
    for key, value in traffic.items():
        require(runtime["trafficVerification"][key] == value, f"{trial_id}: runtime traffic evidence differs")
    require(runtime["trafficVerification"]["workerLiveness"] == runtime["workers"]["liveChecks"][-1], f"{trial_id}: final liveness differs")
    readiness = trial["readinessEvidence"]
    require(readiness["schema"] == "finnor.recovery.readiness.v1", f"{trial_id}: readiness schema differs")
    for key in ("bundle", "database", "runtimeRoles", "receipts", "dumpSha256"):
        require(readiness[key] == trial[key], f"{trial_id}: pre-admission evidence differs for {key}")
    versions = index_by(trial["replacementSecretVersions"], "name", trial_id + " secret versions")
    observations = trial["managedSecretVersionObservations"]
    require(set(trial["managedSecretReads"]) == set(versions) == {item["name"] for item in observations}, f"{trial_id}: missing secret read")
    for observed in observations:
        require(observed["versionId"] == versions[observed["name"]]["versionId"], f"{trial_id}: secret version differs")
    for original_secret in report["sourceManagedSecretReads"]:
        require(versions[original_secret["name"]]["versionId"] == original_secret["versionId"], f"{trial_id}: original immutable credential changed")
    phase_values = {key: finite(trial["phases"][key], trial_id + " " + key) for key in PHASES if key != "unattributedInsideEndpointMs"}
    require(set(trial["phases"]) == set(phase_values), f"{trial_id}: phase schema changed; review analyzer before use")
    residual = elapsed - math.fsum(phase_values.values())
    require(residual >= -1e-6, f"{trial_id}: phases overlap or exceed endpoint")
    phase_values["unattributedInsideEndpointMs"] = max(0.0, residual)
    return {"sample": trial["sample"], "method": trial["method"], "id": trial_id, "lossDeclaredAt": trial["lossDeclaredAt"],
            "recoveryPointAgeMs": finite(trial["recoveryPointAgeMs"], trial_id + " point age"), "elapsedMs": elapsed,
            **phase_values, "cleanupAfterVerifiedOperationMs": finite(trial["cleanupAfterVerifiedOperationMs"], trial_id + " cleanup"),
            "verifiedTables": trial["database"]["verifiedTables"], "verifiedRows": trial["database"]["verifiedRows"],
            "downloadedVersions": len(browser["downloads"]), "protectedReceipts": receipts["exactReceipts"],
            "liveWorkerClasses": len(runtime["workers"]["runtimes"]), "endpointEvidenceValidated": True}


def verify_cohort(report: dict, directory: Path, input_files: list[dict]) -> tuple[list[dict], list[dict]]:
    require(report["schema"] == "finnor.recovery.loss-rehearsal.v1", "Unrecognized report schema")
    require(report["status"] == "PASS_CONTROLLED_REHEARSAL_WITH_DECLARED_SCOPE", "Cohort is incomplete or failed; do not produce a successful comparison")
    require(report["sourceContentStable"] is True, "Runtime source changed during cohort")
    require(report["samplesPerMethod"] == 20 and len(report["pairs"]) == 20 and len(report["trials"]) == 40,
            "This analysis requires the complete declared 20-pair / 40-trial cohort")
    require(report["comparison"]["browserIncludedEveryTrial"] is True, "Routes-only results cannot establish the browser endpoint")
    require(report["resources"] == {"maxConnections": 24, "sharedBuffers": "64MB", "fsync": True, "fullPageWrites": True,
            "workerConcurrencyPerClass": 1, "workerClassProcesses": 4, "apiProcesses": 1, "frontendProcesses": 1, "browserContexts": 1},
            "Configured resource scope changed; review before comparing")
    require(report["reconciliation"]["allTables"] == len(report["reconciliation"]["tableIntegrity"]), "Table inventory count differs")
    require(report["reconciliation"]["allRows"] == sum(item["rows"] for item in report["reconciliation"]["tableIntegrity"].values()), "Row inventory count differs")
    require(len(report["reconciliation"]["acknowledgedAfterCut"]) == 1, "Post-cut acknowledgment inventory changed")
    require(len(report["reconciliation"]["unacknowledgedDuringLoss"]) == 20, "Missing interrupted-write accounting")
    source_roles = index_by(report["originalRuntimeRoles"]["roles"], "rolname", "original roles")
    require(set(source_roles) == {"finnor_app", "finnor_worker"}, "Runtime role inventory differs")
    for role in source_roles.values():
        require(role["rolcanlogin"] is True and all(role[key] is False for key in ("rolsuper", "rolcreaterole", "rolcreatedb", "rolreplication", "rolbypassrls")), "Unsafe recorded role posture")
    trials = report["trials"]
    require(len({trial["id"] for trial in trials}) == 40, "Duplicate trial identity")
    indexed = {(trial["sample"], trial["method"]): trial for trial in trials}
    require(len(indexed) == 40 and set(indexed) == {(sample, method) for sample in range(1, 21) for method in METHODS}, "Missing or duplicate paired trial")
    pairs = index_by(report["pairs"], "sample", "pairs")
    require(set(pairs) == set(range(1, 21)), "Pair numbering is incomplete")
    cut_ms = epoch_ms(report["backup"]["recoveryPoint"]["capturedAt"])
    pair_rows = []
    for sample in range(1, 21):
        pair = pairs[sample]
        require(pair["status"] == "PASS", f"Pair {sample}: failed")
        require(pair["launchOrder"] == list(METHODS if sample % 2 else METHODS[::-1]), f"Pair {sample}: launch order did not alternate")
        age = epoch_ms(pair["lossDeclaredAt"]) - cut_ms
        require(age >= 0 and pair["recoveryPointAgeMs"] == age, f"Pair {sample}: checkpoint age differs from actual recorded loss")
        baseline, candidate = (indexed[(sample, method)] for method in METHODS)
        for trial in (baseline, candidate):
            require(trial["lossDeclaredAt"] == pair["lossDeclaredAt"] and trial["recoveryPointAgeMs"] == age, f"Pair {sample}: loss clock/age mismatch")
            require(trial["id"] == f"{trial['method']}-{sample:02d}", f"Pair {sample}: trial identity mismatch")
        logical_ms = finite(baseline["elapsedMs"], "logical elapsed", positive=True)
        image_ms = finite(candidate["elapsedMs"], "prepared-image elapsed", positive=True)
        pair_rows.append({"sample": sample, "lossDeclaredAt": pair["lossDeclaredAt"], "recoveryPointAgeMs": age,
                          "firstLaunched": pair["launchOrder"][0], "logicalMs": logical_ms, "preparedImageMs": image_ms,
                          "savedMs": logical_ms - image_ms, "withinPairSpeedup": logical_ms / image_ms,
                          "exactRecordedAgeDumpAndResourcesMatch": True})
    rows = [verify_trial(indexed[(sample, method)], report, directory, input_files) for sample in range(1, 21) for method in METHODS]
    require(report["faults"] and all(fault["status"] == "PASS" for fault in report["faults"]), "A fault rehearsal did not pass")
    write_faults = [fault for fault in report["faults"] if fault["scenario"] == "loss-during-write-and-original-database-reappearance"]
    require({fault["sample"] for fault in write_faults} == set(range(1, 21)) and len(write_faults) == 20, "Missing real original-return/write-loss checks")
    provider = report["providerLoss"]
    require(provider["status"] == "PASS" and provider["provider"]["physicalPosts"] == 1 and provider["provider"]["independentGets"] == 1,
            "Separate provider-loss/readback rehearsal failed")
    return rows, pair_rows


def write_csv(path: Path, rows: list[dict]) -> None:
    with path.open("w", encoding="utf-8", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=list(rows[0]))
        writer.writeheader()
        writer.writerows(rows)


def figures(output: Path, rows: list[dict], summary: dict, report_sha: str) -> list[str]:
    try:
        import matplotlib
        matplotlib.use("Agg")
        import matplotlib.pyplot as plt
        from matplotlib.ticker import MaxNLocator, PercentFormatter
    except ImportError as error:
        raise EvidenceError("Matplotlib is required for PNG/SVG publication figures; use a Python environment with matplotlib installed") from error
    plt.rcParams.update({"font.family": "DejaVu Sans", "font.size": 10, "axes.titlesize": 12,
                         "axes.labelsize": 10, "axes.spines.top": False, "axes.spines.right": False,
                         "svg.fonttype": "none", "savefig.facecolor": "white"})
    footer = f"Current cohort only · 20 paired losses · shared host, matching configured limits · report SHA-256 {report_sha[:12]}"
    figure, axes = plt.subplots(1, 2, figsize=(11.8, 5.25))
    for method in METHODS:
        selected = [row for row in rows if row["method"] == method]
        values = [row["elapsedMs"] / 1000 for row in selected]
        axes[0].plot([row["sample"] for row in selected], values, marker="o", markersize=4.2, linewidth=1.6,
                     color=COLORS[method], label=LABELS[method])
        ordered = sorted(values)
        axes[1].step([0] + ordered, [0] + [(index + 1) / len(ordered) for index in range(len(ordered))],
                     where="post", linewidth=1.8, color=COLORS[method], label=LABELS[method])
        p95 = summary["methods"][method]["elapsedMs"]["p95"] / 1000
        axes[1].plot([p95, p95], [0, .95], color=COLORS[method], linestyle=":", linewidth=1)
        axes[1].scatter([p95], [.95], color=COLORS[method], s=30, zorder=5)
    axes[0].set(title="A   Recorded time for each paired loss", xlabel="Paired loss", ylabel="Loss to verified operation (seconds)")
    axes[0].set_xlim(.5, 20.5); axes[0].set_ylim(bottom=0); axes[0].xaxis.set_major_locator(MaxNLocator(integer=True, nbins=10))
    axes[0].legend(frameon=False, loc="best")
    axes[1].set(title="B   Empirical completion distribution", xlabel="Loss to verified operation (seconds)", ylabel="Completed fraction")
    axes[1].set_xlim(left=0); axes[1].set_ylim(0, 1.03); axes[1].yaxis.set_major_formatter(PercentFormatter(1))
    axes[1].axhline(.95, color="#747B83", linestyle="--", linewidth=.9, zorder=0)
    for axis in axes:
        axis.grid(axis="y", color="#DDE2E7", linewidth=.7, zorder=0)
        axis.set_axisbelow(True)
    ratio = summary["ratioOfMethodP95s"]
    figure.suptitle("Loss to verified employee operation", fontsize=16, fontweight="bold", x=.06, ha="left")
    figure.text(.06, .89, f"Nearest-rank p95 ratio: {ratio:.3f}×   |   Requested target: 100×   |   {summary['target100xStatus'].replace('_', ' ')}", fontsize=11)
    figure.text(.06, .025, footer, fontsize=8.5, color="#485563")
    figure.subplots_adjust(left=.07, right=.98, top=.79, bottom=.18, wspace=.30)
    names = []
    for suffix in ("png", "svg"):
        name = "recovery-timings." + suffix
        figure.savefig(output / name, dpi=300, metadata={"Creator": "FINNOR current-cohort evidence analyzer", "Date": None} if suffix == "svg" else {"Software": "FINNOR current-cohort evidence analyzer"})
        names.append(name)
    plt.close(figure)
    figure, axis = plt.subplots(figsize=(11.8, 4.7))
    phase_colors = ("#8096AC", "#977CB0", "#49A2BC", "#D6904A", "#78A35B", "#245B86", "#BCC5CD")
    for position, method in enumerate(METHODS):
        left = 0.0
        for (phase, label), color in zip(PHASES.items(), phase_colors):
            value = summary["methods"][method]["additivePhasesMs"][phase]["mean"] / 1000
            axis.barh(position, value, left=left, height=.53, color=color, edgecolor="white", linewidth=.6,
                      label=label if position == 0 else None)
            left += value
        axis.text(left + .15, position, f"{left:.2f} s", va="center", fontsize=10)
    axis.set_yticks([0, 1], [LABELS[method] for method in METHODS]); axis.invert_yaxis()
    axis.set_xlabel("Mean elapsed time inside the endpoint (seconds)")
    axis.set_xlim(0, max(summary["methods"][method]["elapsedMs"]["mean"] for method in METHODS) / 1000 * 1.13)
    axis.grid(axis="x", color="#DDE2E7", linewidth=.7); axis.set_axisbelow(True)
    axis.legend(loc="upper left", bbox_to_anchor=(-.02, -.28), ncol=3, frameon=False, fontsize=8.5)
    figure.suptitle("Where the measured time was spent", fontsize=16, fontweight="bold", x=.06, ha="left")
    figure.text(.06, .89, "Additive outer phases; residual includes crash waiting, role/readback checks and coordination gaps.", fontsize=10)
    figure.text(.06, .83, "Image copying, verification and startup are inside target provisioning; logical SQL restore is timed separately.", fontsize=9.5)
    figure.text(.06, .035, "Nested browser/worker timings are not added again. Runtime teardown and later target cleanup are outside this endpoint.", fontsize=8.5, color="#485563")
    figure.subplots_adjust(left=.16, right=.96, top=.76, bottom=.37)
    for suffix in ("png", "svg"):
        name = "recovery-stages." + suffix
        figure.savefig(output / name, dpi=300, metadata={"Creator": "FINNOR current-cohort evidence analyzer", "Date": None} if suffix == "svg" else {"Software": "FINNOR current-cohort evidence analyzer"})
        names.append(name)
    plt.close(figure)
    return names


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path, default=HERE / "evidence/replayed/recovery-report.json")
    parser.add_argument("--output", type=Path, help="Default: analysis directory beside the input report")
    arguments = parser.parse_args()
    report_path = arguments.report.resolve()
    output = (arguments.output or report_path.parent / "analysis").resolve()
    report, report_sha = read_json(report_path)
    inputs = [{"path": report_path.name, "sha256": report_sha}]
    rows, pairs = verify_cohort(report, report_path.parent, inputs)
    methods = {}
    stages = []
    for method in METHODS:
        selected = [row for row in rows if row["method"] == method]
        methods[method] = {"elapsedMs": describe([row["elapsedMs"] for row in selected]),
                           "additivePhasesMs": {phase: describe([row[phase] for row in selected]) for phase in PHASES},
                           "runtimeTeardownOutsideEndpointMs": describe([row["cleanupAfterVerifiedOperationMs"] for row in selected])}
        for phase in PHASES:
            values = methods[method]["additivePhasesMs"][phase]
            stages.append({"method": method, "stage": phase, "scope": "additive_inside_endpoint", "count": values["count"],
                           "meanMs": values["mean"], "p50Ms": values["p50"], "p95Ms": values["p95"]})
        close_number(report["comparison"][method]["p50Ms"], methods[method]["elapsedMs"]["p50"], method + " reported p50")
        close_number(report["comparison"][method]["p95Ms"], methods[method]["elapsedMs"]["p95"], method + " reported p95")
        require(report["comparison"][method]["count"] == 20 and report["comparison"][method]["failures"] == 0, "Reported trial count differs")
    ratio = methods["logical"]["elapsedMs"]["p95"] / methods["prepared-image"]["elapsedMs"]["p95"]
    close_number(report["comparison"]["p95Ratio"], ratio, "reported p95 ratio")
    close_number(report["target100x"]["measuredP95Ratio"], ratio, "reported target ratio")
    target = "MET_IN_CONTROLLED_REHEARSAL" if ratio >= 100 else "NOT_MET"
    require(report["target100x"]["status"] == target and report["target100x"]["threshold"] == 100, "Target classification differs")
    summary = {"schema": "finnor.recovery.current-cohort-analysis.v1", "status": "PASS_RECORDED_EVIDENCE_CONSISTENCY",
               "cohortScope": "ONE_CURRENT_INPUT_REPORT_ONLY_NO_POOLING_OR_RECONSTRUCTION", "inputReportSha256": report_sha,
               "revision": report["revision"], "sourceContentSha256": report["sourceContentSha256"],
               "analyzerSha256": sha256(Path(__file__).read_bytes()), "inputArtifacts": inputs,
               "pairedLosses": 20, "validatedEndpoints": 40, "percentileEstimator": "nearest-rank", "methods": methods,
               "ratioOfMethodP95s": ratio, "target100xStatus": target,
               "pairedSpeedupRatios": describe([pair["withinPairSpeedup"] for pair in pairs]),
               "pairedTimeSavedMs": describe([pair["savedMs"] for pair in pairs]),
               "pairsFasterWithImage": sum(pair["savedMs"] > 0 for pair in pairs),
               "recoveryPointAgeMs": describe([pair["recoveryPointAgeMs"] for pair in pairs]),
               "matching": {"recordedLossOrigin": True, "checkpointAgeWithinEveryPair": True, "dumpWithinAndAcrossPairs": True,
                            "configuredReplacementResources": True, "commonFrontendArtifact": True},
               "resources": report["resources"], "resourceQualification": report["resourceQualification"],
               "backupAndPreparationReported": {"backup": report["backup"], "frontendPreparation": report["frontendPreparation"]},
               "separateUntimedProviderFault": {"status": report["providerLoss"]["status"],
                   "physicalPosts": report["providerLoss"]["provider"]["physicalPosts"],
                   "independentGets": report["providerLoss"]["provider"]["independentGets"],
                   "lossToVerifiedExternalSettlementMs": report["providerLoss"]["lossToVerifiedExternalSettlementMs"]},
               "limitations": ["Descriptive results for this current 20-pair shared-host engineering cohort; no production SLO confidence bound.",
                   "Recorded fields and sibling evidence are checked; this analysis does not rerun routes, cryptographic source verification or restoration.",
                   "Matching configured limits are not reserved CPU/RAM quotas; host caches were not flushed.",
                   "The separate provider-acceptance/readback fault is outside the paired endpoint p95.",
                   "Outer phase means are additive only with the explicitly calculated residual; individual phase percentiles are not additive.",
                   "Prepared-image copy, verification and startup are included in emptyTargetProvisionMs; its schemaAndDataRestoreMs only times a skipped logical-restore conditional.",
                   "cleanupAfterVerifiedOperationMs excludes subsequent secret-service, PostgreSQL and directory cleanup.",
                   "Logical capture timing/runner CPU exclude JSON serialization, gzip and file writing; PostgreSQL CPU, write overhead and remote durable upload are unmeasured.",
                   "Observed WAL growth is not causal backup WAL attribution. No earlier or lost cohort was included."]}
    if (output / "analysis.json").exists():
        previous, _ = read_json(output / "analysis.json")
        require(previous["inputReportSha256"] == report_sha, "Output already belongs to another report; select a new output directory")
    output.mkdir(parents=True, exist_ok=True)
    write_csv(output / "trial-timings.csv", rows)
    write_csv(output / "paired-timings.csv", pairs)
    write_csv(output / "stage-statistics.csv", stages)
    validation_rows = [{key: row[key] for key in ("id", "sample", "method", "verifiedTables", "verifiedRows", "downloadedVersions",
                                                "protectedReceipts", "liveWorkerClasses", "endpointEvidenceValidated")} for row in rows]
    write_csv(output / "endpoint-validation.csv", validation_rows)
    names = ["trial-timings.csv", "paired-timings.csv", "stage-statistics.csv", "endpoint-validation.csv"]
    names.extend(figures(output, rows, summary, report_sha))
    summary["generatedArtifacts"] = [{"path": name, "sha256": sha256((output / name).read_bytes()), "bytes": (output / name).stat().st_size} for name in names]
    (output / "analysis.json").write_text(json.dumps(summary, indent=2, ensure_ascii=False, allow_nan=False) + "\n", encoding="utf-8")
    print(f"CURRENT COHORT VALIDATED: 20 pairs, 40 complete endpoints; report SHA-256 {report_sha}")
    for method in METHODS:
        value = methods[method]["elapsedMs"]
        print(f"{method}: nearest-rank p50={value['p50']/1000:.6f}s, p95={value['p95']/1000:.6f}s, mean={value['mean']/1000:.6f}s")
    print(f"Ratio of p95s: {ratio:.6f}x; 100x target: {target}; output: {output}")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (EvidenceError, KeyError, TypeError, ValueError, OSError) as error:
        print(f"EVIDENCE ANALYSIS REFUSED: {error}", file=sys.stderr)
        raise SystemExit(2)
