import type { AcquisitionBudget, AcquisitionUsage, InformationAction, InformationObservation } from "../../epistemic-runtime/src/contracts";
import { assertAcquisitionBudget, budgetAllowsAction, consumeActionBudget, createInformationAction,
  informationActionFingerprint, ReadOnlyInformationActionExecutor } from "../../epistemic-runtime/src/information-actions";
import { examineObservation, type InquiryScope } from "../../epistemic-runtime/src/commercial-inquiry";
import { epistemicHash } from "../../epistemic-runtime/src/source-precedence";
import { resolveStrategyBook, strategyScope, type StrategyBook, type StrategyContext, type StrategyFact, type StrategyMethod } from "./strategy-records";
import { compareStrategies } from "./strategy-portfolio";

type Experiment = StrategyBook["experiments"][number];
type Attempt = {
  fingerprint: string; action: InformationAction; authorization: string[];
  requestedAt: number; cutoff: number; optionId: string; test: string; basis: string; source: string;
};
export type StrategyCheckpoint = {
  goalDigest: string; budget: AcquisitionBudget; usage: AcquisitionUsage;
  attempts: Attempt[];
};
export type StrategyOwners = {
  // Existing Work owner holds the immutable input, original grant and
  // charged attempts across resumes. No usage or grant comes from a model.
  load: () => Promise<{ book: unknown; ctx: StrategyContext; checkpoint: StrategyCheckpoint }>;
  authorize: (action: InformationAction) => string[] | null;
  // Atomically fence the expected prior checkpoint, source and authority.
  reserve: (expected: string, next: StrategyCheckpoint, attempt: Attempt) => Promise<boolean>;
  executor: ReadOnlyInformationActionExecutor;
  record: (fingerprint: string, result: InformationObservation) => Promise<void>;
  // Re-read the independent owning evidence, never trust the dispatch response.
  readback: (fingerprint: string) => Promise<InformationObservation | null>;
  // Resolve newly observed inputs from their current owner. A positive
  // answer alone supplies neither prices nor additional capacity.
  discoveredMethods?: (fact: StrategyFact) => Promise<StrategyMethod[]>;
};

export function strategyGoalDigest(book: StrategyBook, ctx: StrategyContext) {
  const { tenantId, principalId, workId, workInputId } = ctx;
  return epistemicHash({ tenantId, principalId, workId, workInputId, goal: book.goal });
}
const same = (a: unknown, b: unknown) => epistemicHash(a) === epistemicHash(b);
const hold = (reason: string) => ({ state: "hold" as const, reason, authorityGranted: false as const });

function request(scope: InquiryScope, e: Experiment, optionId: string, question: string) {
  const option = { adapterId: "SOURCE_TRUTH_OBSERVATION", kind: "INSPECT",
    expectedAuthority: "GOVERNED_OBSERVATION", reason: question } as const;
  return createInformationAction(scope.scope, {
    id: scope.basis, requiredPropositionId: e.test, category: "EXTERNAL_UNKNOWN", reasonCodes: [],
    decisionDependency: { decisionId: scope.scope.decisionId, criticality: "CONSEQUENTIAL", mandatory: true },
    whyUnresolved: question, possibleAcquisitionActions: [option],
    consequenceOfActingWithoutResolution: "No permission to include the unsupported alternative",
  }, option, {
    query: { basis: scope.basis, method: e.id, optionId, source: e.source, question, purpose: scope.purpose,
      recipient: scope.scope.principalId, workId: scope.scope.workId, tenantId: scope.scope.tenantId },
    latency: { expectedMs: e.maximumMs, maximumMs: e.maximumMs },
    cost: { toolUnits: e.costUnits, monetaryUnits: 0 }, sensitivity: ["FINANCIAL"],
  });
}
function valid(checkpoint: StrategyCheckpoint) {
  const { budget, attempts, usage } = checkpoint;
  try { assertAcquisitionBudget(budget) } catch { return false }
  if (attempts.length > Math.min(128, budget.maxActions)) return false;
  let counted: AcquisitionUsage = { actions: 0, userInterruptions: 0, costUnits: 0, latencyMs: 0, selectedActionFingerprints: [] };
  for (const a of attempts) {
    if (a.fingerprint !== informationActionFingerprint(a.action) || a.action.cost.monetaryUnits !== 0
      || !budgetAllowsAction(budget, counted, a.action, new Date(a.requestedAt).toISOString()).allowed) return false;
    counted = consumeActionBudget(counted, a.action, a.action.latency.maximumMs);
  }
  return same(counted, usage);
}

/** One bounded wake. A lost response consumes the grant; on the next wake
 * read back its original identity before considering any different probe. */
export async function advanceStrategyWork(owners: StrategyOwners) {
  async function read() {
    const { book: raw, ctx, checkpoint } = await owners.load();
    const resolved = resolveStrategyBook(raw, ctx);
    if (resolved.status !== "ready") return hold(resolved.missing.join(","));
    const { book } = resolved;
    if (!valid(checkpoint) || checkpoint.goalDigest !== strategyGoalDigest(book, ctx)) return hold("incompatible-continuation");
    const { tenantId, principalId, workId } = ctx;
    const basis = epistemicHash({ scope: strategyScope(ctx), book, allocation: ctx.allocation.snapshotDigest });
    const scope: InquiryScope = { scope: { tenantId, principalId, workId, decisionId: checkpoint.goalDigest },
      purpose: "strategy-evidence", basis, now: ctx.now, budget: checkpoint.budget, usage: checkpoint.usage };
    const facts = new Map<string, StrategyFact>();
    const additions: StrategyMethod[] = [];
    let pending = false;
    for (const a of checkpoint.attempts) {
      if (!same(a.action.scope, scope.scope) || a.requestedAt > ctx.now) return hold("attempt-scope-changed");
      if (a.basis !== basis || ctx.now >= a.cutoff || !same(owners.authorize(a.action), a.authorization)) continue;
      const query = a.action.requiredInput.query;
      const experiment = book.experiments.find(e => e.id === query.method);
      if (!experiment || a.source !== experiment.source || a.test !== experiment.test || typeof query.question !== "string"
        || a.cutoff !== Math.min(Date.parse(experiment.validUntil), Date.parse(book.goal.untilExclusive), Date.parse(scope.budget.deadline))
        || !same(request(scope, experiment, a.optionId, query.question), a.action)) return hold("invalid-probe-binding");
      if (!ctx.canRead(book.goal.root.entityId, a.source)) continue;
      const result = await owners.readback(a.fingerprint);
      if (!result) { pending = true; continue }
      const checked = examineObservation(scope, a.action, a.cutoff, [0, 1], a.authorization, a.requestedAt, result);
      if (checked.state !== "observed" || !same(owners.authorize(a.action), a.authorization)) continue;
      const fact = { id: checked.evidenceId, source: a.source, passed: checked.answer === 1,
        observedAt: checked.observedAt, validUntil: new Date(checked.validUntil).toISOString() };
      facts.set(a.test + ":" + a.optionId, fact);
      if (fact.passed && experiment.kind === "expand-universe" && owners.discoveredMethods) {
        const rows = await owners.discoveredMethods(fact);
        if (!same(owners.authorize(a.action), a.authorization) || rows.length + additions.length + book.methods.length > 512
          || rows.some(m => m.source !== fact.source || !ctx.canRead(m.business, m.source)))
          return hold("unverified-discovered-supply");
        additions.push(...rows);
      }
    }
    const expanded = resolveStrategyBook({ ...book, methods: [...book.methods, ...additions] }, ctx);
    if (expanded.status !== "ready") return hold("invalid-discovered-supply");
    const review = compareStrategies(expanded.book, { ...ctx, evidence: (test, option) =>
      ctx.evidence(test, option) ?? facts.get(test + ":" + option) ?? null });
    return { state: "review" as const, ctx, checkpoint, scope, review, book, pending, findings: [...facts.values()] };
  }
  const cut = await read();
  if (cut.state === "hold") return cut;
  const { ctx, checkpoint, review, book, scope } = cut;
  const inquiry = review.investigation;
  const candidates: Attempt[] = [];
  if (!cut.pending && inquiry && !ctx.signal?.aborted && review.idle && review.search.complete) {
    const experiments = book.experiments.filter(e => e.kind === inquiry.kind && ctx.canRead(book.goal.root.entityId, e.source));
    let examined = 0;
    for (const q of inquiry.questions) for (const e of experiments) {
      if (e.test !== q.test) continue;
      if (++examined > 1024 || ctx.signal?.aborted || (ctx.deadlineMs !== undefined && Date.now() >= ctx.deadlineMs))
        return { state: "inconclusive", review, commissioned: null, authorityGranted: false as const };
      if (checkpoint.attempts.some(a => a.basis === scope.basis && a.test === e.test && a.optionId === q.optionId
        && a.action.requiredInput.query.method === e.id)) continue;
      const action = request(scope, e, q.optionId, q.question);
      const refs = owners.authorize(action);
      const cutoff = Math.min(Date.parse(e.validUntil), Date.parse(book.goal.untilExclusive), Date.parse(scope.budget.deadline));
      if (!refs?.length || new Set(refs).size !== refs.length
        || examineObservation(scope, action, cutoff, [], refs, ctx.now).state !== "pending") continue;
      candidates.push({ action, authorization: refs, fingerprint: informationActionFingerprint(action),
        requestedAt: ctx.now, cutoff, source: e.source, optionId: q.optionId, test: e.test, basis: scope.basis });
    }
  }
  candidates.sort((a, b) => a.action.cost.toolUnits - b.action.cost.toolUnits
    || a.action.latency.maximumMs - b.action.latency.maximumMs || a.fingerprint.localeCompare(b.fingerprint));
  const chosen = candidates[0];
  const alternatives = candidates.map(c => ({ method: c.action.requiredInput.query.method,
    costUnits: c.action.cost.toolUnits, maximumMs: c.action.latency.maximumMs }));
  if (!chosen || checkpoint.attempts.length >= 128) return { state: cut.pending ? "await-readback" : "review",
    review, findings: cut.findings, alternatives, commissioned: null, authorityGranted: false as const };
  const next = { ...checkpoint, usage: consumeActionBudget(checkpoint.usage, chosen.action, chosen.action.latency.maximumMs),
    attempts: [...checkpoint.attempts, chosen] };
  if (!same(owners.authorize(chosen.action), chosen.authorization) || !await owners.reserve(epistemicHash(checkpoint), next, chosen))
    return hold("work-grant-or-cut-changed");
  const fresh = await owners.load();
  if (!same(fresh.checkpoint, next) || fresh.ctx.signal?.aborted || fresh.ctx.now < ctx.now
    || fresh.ctx.now + chosen.action.latency.maximumMs >= chosen.cutoff
    || !same(owners.authorize(chosen.action), chosen.authorization)
    || epistemicHash({ scope: strategyScope(fresh.ctx), book: fresh.book,
      allocation: fresh.ctx.allocation.snapshotDigest }) !== scope.basis) return hold("reconcile-charged-attempt");
  const action = { ...chosen.action, privacyExposure: {
    ...chosen.action.privacyExposure, authorizationEvidenceRefs: chosen.authorization } };
  await owners.record(chosen.fingerprint, await owners.executor.execute(action));
  const after = await read();
  if (after.state === "hold" || !same(after.checkpoint, next)) return hold("reconcile-charged-attempt");
  return { state: after.pending ? "await-readback" : "replanned", review: after.review,
    previous: review.best, findings: after.findings, alternatives, commissioned: chosen.fingerprint, authorityGranted: false as const };
}
