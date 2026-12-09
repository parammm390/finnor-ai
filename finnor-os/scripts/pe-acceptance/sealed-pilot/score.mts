// Preregisters a sealed pilot cohort with the release-gate harness and scores case observations.
// register <sealed-cohort.json> <registration-out.json>
// assess <registration.json> <archived-sha256> <observations-dir> <results-out.json> <report-out.json>
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assessRelease, frozenBaseline, registerRelease } from "../release-gates";

const stages = ["sourcing", "diligence", "acquisition", "financing", "portfolio-operations", "exit"] as const;
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const deadlineSeconds = 120;
const localModel = "local diagnostic observer";
const bedrockModel = "amazon-bedrock (FINNOR default routes)";
const registeredModel = process.env.PILOT_MODEL === "bedrock" ? bedrockModel : localModel;
const resources = (sourceCut: string) => ({
  sourceCut, authority: "read-and-draft-only; no contact, payment, trade or commitment",
  budget: registeredModel === localModel ? `no model provider; ${localModel} only` : `model: ${bedrockModel}; test-only capped key`, deadlineSeconds,
  staffing: "one delegating employee; no reviewer assigned", difficulty: "complex-public-filing",
});
const [mode, ...args] = process.argv.slice(2);

if (mode === "register" && args.length === 2) {
  const cohortBytes = readFileSync(args[0]!);
  const cohort = JSON.parse(cohortBytes.toString("utf8"));
  const registration = {
    schema: "pe-release-registration-v1", runId: `sealed-pilot-${sha256(cohortBytes).slice(0, 12)}`,
    registeredAt: new Date().toISOString(), heldOutDesignEvidence: sha256(cohortBytes),
    sampling: "independent-complex-unseen", verifierTeam: "unassigned-independent-verifier",
    failurePenaltySeconds: deadlineSeconds,
    capabilities: stages.map(stage => ({
      id: `pe-${stage}`, finnorTeam: "finnor-pilot-runner",
      comparator: { team: "unassigned-strongest-eligible-alternative", tools: "unmeasured", selectionEvidence: sha256(`no comparator selected for ${stage}`) },
    })),
    strata: stages.map(stage => ({ id: stage, capability: `pe-${stage}`, stage, role: "deal-team-delegator", operatingModel: "single-fixture-firm" })),
    assignments: cohort.cases.map((row: { id: string; stage: string; requestedPredicate: string; source: { sha256: string } }) => ({
      id: row.id, samplingUnit: row.source.sha256, stratum: row.stage, requestedPredicate: row.requestedPredicate,
      proofKind: "independent-recomputation", resources: resources(`sec-edgar:${row.source.sha256}`),
    })),
  };
  const { digest } = registerRelease(registration);
  writeFileSync(args[1]!, JSON.stringify(registration, null, 2) + "\n", { mode: 0o600 });
  console.log(JSON.stringify({ digest, runId: registration.runId, assignments: registration.assignments.length }));
} else if (mode === "assess" && args.length === 5) {
  const [registrationPath, archived, dir, resultsPath, reportPath] = args as [string, string, string, string, string];
  const registration = readJson(registrationPath);
  const observations = readdirSync(dir).filter(name => name.endsWith(".json")).map(name => ({ name, bytes: readFileSync(join(dir, name)) }));
  const latest = new Map<string, { name: string; bytes: Buffer; body: any }>();
  for (const row of observations) {
    const body = JSON.parse(row.bytes.toString("utf8"));
    if (body.schema !== "finnor.pe.sealed-pilot.case-observation.v1" || body.cohortSha256 !== registration.heldOutDesignEvidence) continue;
    const observedModel: string = body.model ?? localModel;
    if (!registration.assignments.every((assignment: any) => assignment.resources.budget.includes(observedModel))) continue;
    const prior = latest.get(body.caseId);
    if (!prior || prior.body.startedAt < body.startedAt) latest.set(body.caseId, { ...row, body });
  }
  const outcomeOf = (state: string | undefined) => state === "completed" ? "completed" : state === "awaiting_approval" ? "gated-handoff"
    : state === "waiting" ? "partial" : "unresolved";
  const rows = registration.assignments.flatMap((assignment: any) => {
    const observed = latest.get(assignment.id);
    if (!observed) return [];
    const body = observed.body;
    const accepted = body.intake?.status === 202 && typeof (body.intake.body?.objective?.workId ?? body.intake.body?.workId) === "string";
    return [{
      assignmentId: assignment.id, arm: "finnor", resources: assignment.resources,
      intake: accepted ? "accepted" : body.intake ? "refused" : "missing",
      ...(accepted ? { intakeEvidence: { ownerId: "pilot-deal-lead", lifecycleId: String(body.intake.body.objective?.workId ?? body.intake.body.workId), artifactDigest: sha256(observed.bytes) } } : {}),
      outcome: accepted ? outcomeOf(body.loop?.state) : "missing",
    }];
  });
  const startedAt = [...latest.values()].map(row => row.body.startedAt as string).sort()[0] ?? new Date().toISOString();
  const results = { schema: "pe-release-results-v1", registrationDigest: archived, startedAt, rows };
  writeFileSync(resultsPath, JSON.stringify(results, null, 2) + "\n", { mode: 0o600 });
  const assessed = assessRelease(registration, archived, results);
  const report = {
    label: "INTERNAL PILOT - not an independent audit, not a passed gate",
    unmeasured: [
      "Independently verified completion: no independent blinded verifier was assigned, so no proof exists for any case.",
      "Active human time for FINNOR: setup, review and repair were not timed by an independent observer.",
      "Strongest eligible alternative: no comparator was selected or run; its intake, completion and human time are unmeasured, not zero.",
      "Deadline completion: on-time requires verified completion, so it cannot be measured here.",
    ],
    caveats: [
      "The harness schema requires sampling 'independent-complex-unseen'; this cohort was selected by one author session, so that claim is not met.",
      "No model provider was authorized (no spending); FINNOR ran with the local diagnostic observer, which cannot write business content.",
      "Several cases share one issuer; inference treats filings as units without cluster adjustment.",
    ],
    observations: Object.fromEntries([...latest.values()].map(row => [row.body.caseId, { status: row.body.status, revision: row.body.build.revision, sha256: sha256(row.bytes), loopReason: row.body.loop?.reason ?? null, failure: row.body.failure }])),
    assessment: assessed,
    historicalBaseline: frozenBaseline(),
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  console.log(JSON.stringify(assessed.strata.map((row: any) => ({ stratum: row.id, intake: `${row.intake.successes}/${row.intake.assigned}`, verified: `${row.verified.successes}/${row.verified.assigned}`, outcomes: row.outcomes }))));
} else {
  throw new Error("Use register <cohort> <registration-out> or assess <registration> <sha256> <observations-dir> <results-out> <report-out>.");
}
