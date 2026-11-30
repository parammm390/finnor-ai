import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";

const label = z.string().trim().min(1);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const timestamp = z.iso.datetime();
const seconds = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const positiveSeconds = seconds.min(1);
const proofKind = z.enum(["external-after-state", "independent-recomputation"]);
const arm = z.enum(["finnor", "alternative"]);
const resources = z.strictObject({
  sourceCut: label,
  authority: label,
  budget: label,
  deadlineSeconds: positiveSeconds,
  staffing: label,
  difficulty: label,
});
const registrationSchema = z.strictObject({
  schema: z.literal("pe-release-registration-v1"),
  runId: label,
  registeredAt: timestamp,
  heldOutDesignEvidence: sha256,
  sampling: z.literal("independent-complex-unseen"),
  verifierTeam: label,
  failurePenaltySeconds: positiveSeconds,
  capabilities: z.array(z.strictObject({
    id: label,
    finnorTeam: label,
    comparator: z.strictObject({ team: label, tools: label, selectionEvidence: sha256 }),
  })).min(1),
  strata: z.array(z.strictObject({
    id: label, capability: label,
    stage: z.enum(["sourcing", "diligence", "acquisition", "financing", "portfolio-operations", "exit"]),
    role: label, operatingModel: label,
  })).min(1),
  assignments: z.array(z.strictObject({
    id: label, samplingUnit: label, stratum: label, requestedPredicate: label, proofKind, resources,
  })).min(1),
});

const effort = z.strictObject({
  setup: seconds, execution: seconds, review: seconds, repair: seconds, approvals: seconds,
  exceptions: seconds, verification: seconds,
});
const attempt = z.strictObject({
  assignmentId: label,
  arm,
  resources,
  intake: z.enum(["accepted", "receipt-only", "refused", "missing"]),
  intakeEvidence: z.strictObject({ ownerId: label, lifecycleId: label, artifactDigest: sha256 }).optional(),
  outcome: z.enum(["completed", "gated-handoff", "abstained", "partial", "unresolved", "missing"]),
  effort: effort.optional(),
  timeEvidence: sha256.optional(),
  proof: z.strictObject({
    assignmentId: label,
    arm,
    requestedPredicate: label,
    verifierTeam: label,
    blinded: z.boolean(),
    kind: proofKind,
    evidenceDigest: sha256,
    verifiedElapsedSeconds: seconds,
  }).optional(),
});
const resultsSchema = z.strictObject({
  schema: z.literal("pe-release-results-v1"),
  registrationDigest: sha256,
  startedAt: timestamp,
  rows: z.array(attempt),
});
const historicalSchema = z.strictObject({
  schema: z.literal("pe-release-historical-v1"),
  cohort: z.literal("historical-frozen-eight-job"),
  source: label,
  assigned: z.literal(8),
  accepted: z.literal(2),
  verified: z.literal(0),
});

export type RegistrationInput = z.infer<typeof registrationSchema>;
export type ResultsInput = z.infer<typeof resultsSchema>;
type Assignment = RegistrationInput["assignments"][number];
type Attempt = z.infer<typeof attempt>;
type Arm = Attempt["arm"];

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const count = <T>(rows: T[], matches: (row: T) => boolean) =>
  rows.reduce((n, row) => n + Number(matches(row)), 0);

function requireUnique(values: string[], name: string) {
  if (new Set(values).size !== values.length) throw new Error(`Duplicate ${name}.`);
}

export function registerRelease(input: unknown) {
  const registration = registrationSchema.parse(input);
  const { capabilities, strata, assignments } = registration;
  requireUnique(capabilities.map(row => row.id), "capability");
  requireUnique(strata.map(row => row.id), "stratum");
  requireUnique(assignments.map(row => row.id), "assignment");
  requireUnique(assignments.map(row => row.samplingUnit), "sampling unit");
  for (const capability of capabilities) {
    if (capability.finnorTeam === capability.comparator.team) throw new Error("Comparison teams must differ.");
    if ([capability.finnorTeam, capability.comparator.team].includes(registration.verifierTeam)) {
      throw new Error("The verifier team must be independent of both operating teams.");
    }
  }
  const registeredCapabilities = new Set(capabilities.map(row => row.id));
  const stratifiedCapabilities = new Set(strata.map(row => row.capability));
  if (registeredCapabilities.size !== stratifiedCapabilities.size
    || [...stratifiedCapabilities].some(id => !registeredCapabilities.has(id))) {
    throw new Error("Every stratum must belong to a registered capability and every capability needs a stratum.");
  }
  const registeredStrata = new Set(strata.map(row => row.id));
  const assignedStrata = new Set(assignments.map(row => row.stratum));
  if (registeredStrata.size !== assignedStrata.size
    || [...assignedStrata].some(id => !registeredStrata.has(id))) {
    throw new Error("Every assignment must belong to a registered stratum and every stratum needs assignments.");
  }
  return { registration, digest: hash(JSON.stringify(registration)) };
}

// Invert P_p(X >= successes) = 0.05; accumulate the binomial tail in log space.
function lowerBound(successes: number, assigned: number) {
  if (successes === 0) return 0;
  if (successes === assigned) return 0.05 ** (1 / assigned);
  const target = Math.log(0.05);
  let low = 0;
  let high = 1;
  for (let step = 0; step < 53; step++) {
    const p = (low + high) / 2;
    let logTerm = assigned * Math.log(p);
    let logTail = logTerm;
    const logOddsAgainst = Math.log1p(-p) - Math.log(p);
    for (let k = assigned; k > successes; k--) {
      logTerm += Math.log(k / (assigned - k + 1)) + logOddsAgainst;
      const max = Math.max(logTerm, logTail);
      logTail = max + Math.log1p(Math.exp(Math.min(logTerm, logTail) - max));
    }
    if (logTail < target) low = p;
    else high = p;
  }
  return low;
}

function rate(successes: number, assigned: number) {
  return {
    successes, assigned,
    fraction: assigned === 0 ? null : successes / assigned,
    lower95: assigned === 0 ? null : lowerBound(successes, assigned),
  };
}

function rateGate(successes: number, assigned: number) {
  const measurement = rate(successes, assigned);
  return { ...measurement, passed: measurement.lower95 !== null && measurement.lower95 >= 0.95 };
}

function score(row: Attempt | undefined, assignment: Assignment, verifierTeam: string) {
  const accepted = row?.intake === "accepted" && row.intakeEvidence !== undefined;
  const proof = row?.proof;
  const verified = accepted && row.outcome === "completed" && proof !== undefined && proof.blinded
    && proof.assignmentId === assignment.id && proof.requestedPredicate === assignment.requestedPredicate
    && proof.arm === row.arm && proof.kind === assignment.proofKind && proof.verifierTeam === verifierTeam;
  const activeSeconds = row?.effort && row.timeEvidence
    ? Object.values(row.effort).reduce((sum, part) => sum + part, 0) : null;
  return {
    accepted,
    outcome: row?.outcome ?? "missing",
    verified,
    onTime: verified && proof.verifiedElapsedSeconds <= assignment.resources.deadlineSeconds,
    activeSeconds,
  };
}

type Scores = Record<Arm, ReturnType<typeof score>>;

function aggregateTime(rows: Scores[], arm: Arm, failurePenaltySeconds: number) {
  let activeSeconds = 0;
  let failedOrLateSeconds = 0;
  let timed = 0;
  let failuresOrLate = 0;
  for (const row of rows) {
    const score = row[arm];
    if (!score.onTime) failuresOrLate++;
    if (score.activeSeconds === null) continue;
    timed++;
    activeSeconds += score.activeSeconds;
    if (!score.onTime) failedOrLateSeconds += score.activeSeconds;
  }
  const penalized = activeSeconds + failuresOrLate * failurePenaltySeconds;
  return {
    timed, activeSeconds, failedOrLateSeconds, failuresOrLate,
    penalizedSeconds: timed === rows.length && Number.isSafeInteger(penalized) ? penalized : null,
  };
}

const ratio = (finnor: number | null, alternative: number | null) =>
  finnor !== null && alternative !== null && alternative > 0 ? finnor / alternative : null;

function compareHumanTime(rows: Scores[], failurePenaltySeconds: number) {
  const solved = rows.filter(row => row.finnor.verified && row.alternative.verified);
  const pairedFinnor = aggregateTime(solved, "finnor", 0);
  const pairedAlternative = aggregateTime(solved, "alternative", 0);
  const pairedRatio = ratio(pairedFinnor.penalizedSeconds, pairedAlternative.penalizedSeconds);
  const finnor = aggregateTime(rows, "finnor", failurePenaltySeconds);
  const alternative = aggregateTime(rows, "alternative", failurePenaltySeconds);
  const failureAwareRatio = ratio(finnor.penalizedSeconds, alternative.penalizedSeconds);
  return {
    paired: { cases: solved.length, finnorSeconds: pairedFinnor.penalizedSeconds,
      alternativeSeconds: pairedAlternative.penalizedSeconds, ratio: pairedRatio },
    failureAware: { assigned: rows.length, finnor, alternative, ratio: failureAwareRatio },
    passed: pairedRatio !== null && pairedRatio <= 0.1 && failureAwareRatio !== null && failureAwareRatio <= 0.1,
  };
}

export function assessRelease(input: unknown, expectedDigest: string, resultInput: unknown) {
  const { registration, digest } = registerRelease(input);
  const results = resultsSchema.parse(resultInput);
  if (digest !== expectedDigest || digest !== results.registrationDigest) {
    throw new Error("Registration digest does not match the preregistered digest.");
  }
  if (Date.parse(registration.registeredAt) >= Date.parse(results.startedAt)) {
    throw new Error("Registration must precede the run: archive it before work begins.");
  }
  const assignmentById = new Map(registration.assignments.map(row => [row.id, row]));
  const attempts: Record<Arm, Map<string, Attempt>> = { finnor: new Map(), alternative: new Map() };
  for (const row of results.rows) {
    const assignment = assignmentById.get(row.assignmentId);
    if (!assignment) throw new Error(`Result for unassigned case: ${row.assignmentId}.`);
    if (attempts[row.arm].has(row.assignmentId)) {
      throw new Error(`Duplicate result: ${row.assignmentId} / ${row.arm}.`);
    }
    if (JSON.stringify(row.resources) !== JSON.stringify(assignment.resources)) {
      throw new Error(`Mismatched resources: ${row.assignmentId} / ${row.arm}.`);
    }
    attempts[row.arm].set(row.assignmentId, row);
  }
  const stratumById = new Map(registration.strata.map(stratum => [stratum.id, stratum]));
  const scoresByStratum = new Map<string, Scores[]>();
  const scoresByCapability = new Map<string, Scores[]>();
  for (const assignment of registration.assignments) {
    const capability = stratumById.get(assignment.stratum)!.capability;
    const scores = {
      finnor: score(attempts.finnor.get(assignment.id), assignment, registration.verifierTeam),
      alternative: score(attempts.alternative.get(assignment.id), assignment, registration.verifierTeam),
    };
    for (const [index, key] of [[scoresByStratum, assignment.stratum], [scoresByCapability, capability]] as const) {
      const group = index.get(key);
      if (group) group.push(scores);
      else index.set(key, [scores]);
    }
  }
  const strata = registration.strata.map(stratum => {
    const rows = scoresByStratum.get(stratum.id)!;
    const assigned = rows.length;
    const accepted = count(rows, row => row.finnor.accepted);
    const outcomes = Object.fromEntries(attempt.shape.outcome.options.map(outcome => [
      outcome, count(rows, row => row.finnor.outcome === outcome),
    ]));
    return {
      ...stratum, outcomes,
      intake: rateGate(accepted, assigned),
      verified: rateGate(count(rows, row => row.finnor.verified), assigned),
      verifiedAmongAccepted: rate(count(rows, row => row.finnor.accepted && row.finnor.verified), accepted),
      alternativeVerified: rate(count(rows, row => row.alternative.verified), assigned),
      deadline: {
        finnor: rate(count(rows, row => row.finnor.onTime), assigned),
        alternative: rate(count(rows, row => row.alternative.onTime), assigned),
      },
    };
  });
  const capabilities = registration.capabilities.map(({ id, comparator }) => ({
    id, comparator, humanTime: compareHumanTime(scoresByCapability.get(id)!, registration.failurePenaltySeconds),
  }));
  return {
    cohort: "prospective" as const,
    runId: registration.runId, registrationDigest: digest,
    failurePenaltySeconds: registration.failurePenaltySeconds, strata, capabilities,
    passed: strata.every(row => row.intake.passed && row.verified.passed)
      && capabilities.every(row => row.humanTime.passed),
  };
}

const frozenDigest = "b0aea475e85eece18315d692cb90f8dafcdcf783140f1a19cfaddf488336dffd";

export function frozenBaseline(contents = readFileSync(new URL("./frozen-eight-job.v1.json", import.meta.url), "utf8")) {
  const canonicalContents = contents.replaceAll("\r\n", "\n");
  if (hash(canonicalContents) !== frozenDigest) throw new Error("Frozen historical baseline digest mismatch.");
  const historical = historicalSchema.parse(JSON.parse(canonicalContents));
  return {
    schema: historical.schema, cohort: historical.cohort, source: historical.source, digest: frozenDigest,
    intake: rateGate(historical.accepted, historical.assigned),
    verified: rateGate(historical.verified, historical.assigned),
    humanTime: null, deadline: null, passed: false,
  };
}
