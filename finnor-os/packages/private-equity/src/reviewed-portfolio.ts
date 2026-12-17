import { gunzipSync } from "node:zlib";
import { createPublicKey, verify } from "node:crypto";
import { z } from "zod";
import type { AllocationOutstandingCommitment, AllocationResource } from "@finnor/shared-types";
import { AllocationContractError, allocationDerivedQuantity, sameAllocationRef } from "../../epistemic-runtime/src/allocation-contracts";
import { allocationSchedule, verifyCanonicalResourceSchedules } from "../../epistemic-runtime/src/allocation-resource-check";
import { originalPortfolioPopulation } from "../../epistemic-runtime/src/project-z/z1-shared-work/portfolio-population";
import { canonicalJson, epistemicHash } from "../../epistemic-runtime/src/source-precedence";
import { originalReliefBook, proposeReliefPolicy } from "../../epistemic-runtime/src/project-z/z3-viability/relief-policy";
import { liftReliefWitness, verifyReliefPolicy } from "../../epistemic-runtime/src/project-z/z3-viability/relief-verification";
import { ExperimentRefSchema } from "../../epistemic-runtime/src/experiments";
import { evaluateSupplierScenarios, supplierBasis, verifyCommercialProposal } from "./supplier-underwriting";
import type { ReviewedRebateBasis } from "./reviewed-rebate-basis";
import type { reviewedSupplierInputsTx } from "./underwriting-repository";

type Inputs = NonNullable<Awaited<ReturnType<typeof reviewedSupplierInputsTx>>>;
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const signature = z.string().regex(/^[A-Za-z0-9_-]{86}$/);
const commitment = z.string().regex(/^sha256:[a-f0-9]{64}$/);
// The independently confirmed question and the binding supplier offer are
// part of the signed cut. Neither the selected key nor the assumptions digest
// is accepted solely on the planner's word.
const discovery = z.object({
  assumptionsDigest: commitment, boundKey: commitment, ownerOfferId: z.string().min(1).max(128),
  proposalDigest: hash, evidenceDigest: z.string().regex(/^(sha256:)?[a-f0-9]{64}$/),
  questionId: z.string().min(1).max(128), questionDigest: hash, chargedFingerprint: hash,
  askedAt: z.int().nonnegative(), inputId: z.uuid(),
}).strict();
const receipt = z.object({
  cut: z.object({
    schema: z.literal("finnor.disposable.supplier-portfolio.v1"),
    basis: supplierBasis, book: originalReliefBook, cashRef: ExperimentRefSchema,
    slotRef: ExperimentRefSchema, loopId: z.uuid(), documentId: z.uuid(), versionId: z.uuid(),
    sourceHash: hash, runId: z.uuid(), resultHash: z.string().regex(/^sha256:[a-f0-9]{64}$/), reviewId: z.uuid(), dealId: z.uuid(),
    // One pre-empted unit of a non-transferable, named collection right.
    collectionRight: hash, exclusiveUntil: z.number().int().positive(),
    purpose: z.literal("DISPOSABLE_PORTFOLIO_REBATE"), discovery: discovery.optional(),
  }).strict(),
  signatures: z.object({ demand: signature, supplier: signature, treasury: signature }).strict(),
  selected: z.string().min(1).max(128), proposal: z.unknown().optional(),
}).strict();

const unavailable = () => new AllocationContractError("STALE_INPUT","Current reviewed supplier backing is unavailable");

/** A memo or planner cannot install keys. These are isolated test issuers,
 * not a live trust registry. Require all three, signing the complete same
 * cut with distinct keys and role-separated preimages. No live fallback. */
function authenticated(input: z.infer<typeof receipt>) {
  try {
    if (process.env.NODE_ENV !== "test" ||
        !["127.0.0.1","localhost","[::1]"].includes(new URL(process.env.DATABASE_URL ?? "").hostname)) return false;
    const keys = JSON.parse(process.env.FINNOR_TEST_PORTFOLIO_KEYS ?? "{}");
    const distinct = new Set<string>();
    for (const role of ["demand","supplier","treasury"] as const) {
      const key = createPublicKey({ type: "spki", format: "der", key: Buffer.from(keys[role], "base64url") });
      distinct.add(key.export({ type: "spki", format: "der" }).toString("base64url"));
      if (key.asymmetricKeyType !== "ed25519" ||
          !verify(null, Buffer.from(canonicalJson({ role, cut: input.cut })), key, Buffer.from(input.signatures[role],"base64url")))
        return false;
    }
    return distinct.size === 3;
  } catch { return false; }
}

/** Only further restrict an existing one-slot test decision. Nothing here
 * authenticates a live supplier, authorizes a transfer, or records income. */
export function verifyReviewedPortfolio(inputs: Inputs, vote: ReviewedRebateBasis,
  identity: { tenantId: string; principalId: string; entityId: string }, now: number) {
  const parsed = receipt.safeParse(inputs.portfolio);
  if (!parsed.success || !authenticated(parsed.data)) throw unavailable();
  const { cut, selected } = parsed.data, { basis: b, book } = cut;
  if (cut.runId !== inputs.runId || cut.resultHash !== inputs.resultHash || b.evidence !== inputs.inputHash ||
      cut.sourceHash !== vote.sourceByteSha256 || cut.documentId !== vote.documentId || cut.versionId !== vote.versionId ||
      cut.reviewId !== vote.reviewId || cut.loopId !== vote.objectiveLoopId || cut.dealId !== vote.dealId ||
      b.workId !== vote.workId || b.tenantId !== identity.tenantId || b.principalId !== identity.principalId ||
      b.entityId !== identity.entityId || b.originalDeadline !== Date.parse(vote.originalDeadlineAt) ||
      !sameAllocationRef(cut.slotRef,vote.resourceRef) || book.revision !== b.revision || book.decideAt !== b.dates[0] ||
      !(b.dates[0] <= inputs.memoAt && inputs.memoAt <= now) ||
      book.deadline !== b.originalDeadline || book.deliverAt !== book.deadline ||
      cut.exclusiveUntil <= Math.max(book.deadline,b.dates[4]) || b.dates[1] <= book.deadline ||
      book.programmes.length !== 1 || book.programmes[0]!.id !== b.workId ||
      book.programmes[0]!.earlyActor !== b.principalId || book.programmes[0]!.release.expiresAt <= now)
    throw unavailable();
  // IC memo history has a fixed 32 KiB limit. Expand the test-only envelope
  // only after authenticating the signed cut. The digest and underwriting
  // still apply to the complete decoded proposal, including every alternative.
  let { proposal } = parsed.data;
  if (typeof proposal === "string") {
    try {
      if (!cut.discovery || proposal.length > 24000 || !/^gzip:[A-Za-z0-9_-]+$/.test(proposal)) throw unavailable();
      const encoded = proposal.slice(5), bytes = Buffer.from(encoded, "base64url");
      if (bytes.toString("base64url") !== encoded) throw unavailable();
      const decoded = gunzipSync(bytes, {maxOutputLength: 256 * 1024}).toString("utf8");
      proposal = JSON.parse(decoded);
      if (canonicalJson(proposal) !== decoded) throw unavailable();
    } catch { throw unavailable(); }
  }
  const pins = cut.discovery;
  if (pins ? !proposal || pins.ownerOfferId !== selected || pins.proposalDigest !== epistemicHash(proposal)
      || !b.answer || pins.askedAt > b.answer.availableAt || pins.inputId !== inputs.workInputId
      : proposal !== undefined) throw unavailable();
  const assessment = pins
    ? verifyCommercialProposal(b, proposal, now, pins, {
        runId: inputs.runId, memoAt: inputs.memoAt, collectionRight: cut.collectionRight,
      })
    : evaluateSupplierScenarios(b, selected, now);
  if (assessment.status !== "CHECKED") throw unavailable();
  const policy = proposeReliefPolicy(book);
  const proof = verifyReliefPolicy(book,policy);
  if (proof.status !== "CHECKED" || proof.worst.units > 1) throw unavailable();
  const cutDigest = epistemicHash(cut);
  const offer = b.offers.find(o => o.id === selected);
  // A single supplier submission needs one timely answer and an enforceable
  // non-recourse term. Other structures can be evaluated without a dispatch grant.
  const portfolio = pins && b.answer && offer?.routes === "one" &&
    offer.obligation === "ONLY_AGAINST_IRREVOCABLE_COLLECTION" ? {
      cutDigest, collectionRight: cut.collectionRight, selectedId: selected, termRef: offer.termRef,
      route: b.answer.route, answerRef: b.answer.ref, answerBy: b.answer.expiresAt,
      originalDeadlineAt: vote.originalDeadlineAt,
    } : null;
  if (pins && (!portfolio || book.programmes[0]!.release.recipient !== b.principalId ||
      book.programmes[0]!.release.kind !== "pattern" || book.programmes[0]!.release.availableAt !== b.answer?.availableAt ||
      book.programmes[0]!.release.expiresAt !== b.answer?.expiresAt || book.programmes[0]!.release.disposition !== "guaranteed"))
    throw unavailable();
  const plan = {
    ...(portfolio ? { portfolio } : {}),
    cutDigest, collectionRight: cut.collectionRight, policy, proof,
    worstAssignments: liftReliefWitness(book,policy,proof.worst), assessment,
    dependencies: { runId: inputs.runId, inputHash: inputs.inputHash, resultHash: inputs.resultHash,
      memoId: inputs.memoId, decisionId: vote.decisionId, packet: vote.packetRevisionId, rights: b.rights },
    originalDeadlineAt: vote.originalDeadlineAt, executionAuthorityGranted: false as const,
  };
  return { plan, cut, remaining: inputs.remaining };
}

export type ReviewedPortfolio = ReturnType<typeof verifyReviewedPortfolio>;

// Do not turn an unknown duty into spare capacity by filtering its missing
// envelope out of both calendars.
export function reviewedExposure(outstanding: AllocationOutstandingCommitment[], resourceId: string) {
  if (!originalPortfolioPopulation(outstanding).valid || outstanding.some(o =>
    !o.envelopes.length || new Set(o.envelopes.map(e => e.resourceId)).size !== o.envelopes.length))
    throw unavailable();
  return outstanding.map(o => ({ ...o, envelopes: o.envelopes.filter(e => e.resourceId === resourceId) }))
    .filter(o => o.envelopes.length);
}

/** Rebuild the independent funding schedule under the current portfolio
 * lock. Cash and the award use distinct calendars and cannot share a
 * covenant. The fixed owner rejects any crossing term before projecting. */
export function checkReviewedCash(portfolio: ReviewedPortfolio, cash: AllocationResource,
  outstanding: AllocationOutstandingCommitment[], now: number) {
  const { basis: b } = portfolio.cut;
  const due = BigInt(b.prior) + BigInt(b.amendment);
  if (!sameAllocationRef(cash.ref,portfolio.cut.cashRef) || cash.tenantId !== b.tenantId ||
      cash.ownerRef.id !== b.principalId || cash.legalEntityRef.id !== b.entityId || cash.scopeRef.id !== b.entityId ||
      cash.rightsRef !== b.rights || cash.unit !== b.currency || cash.currency !== b.currency ||
      cash.resourceClass !== "CASH" || cash.kind !== "STOCK" || cash.beliefPins.length ||
      cash.covenants.length || !cash.permittedRoots.some(r => r.entityType === "pe_deal" && r.entityId === portfolio.cut.dealId) ||
      cash.horizon.periods !== 4 || cash.safetyMargin !== b.floor || !(Date.parse(cash.validUntil) > b.dates[4]) ||
      // S5 reserves the full first period. A binding answer can arrive inside
      // that period, but never in a later period or after the decision.
      !b.dates.every((date,i) => (i ? date === Date.parse(cash.horizon.startAt) + i * cash.horizon.periodMs
        : date >= Date.parse(cash.horizon.startAt) && date < b.dates[1]) &&
        cash.availability[i]?.amount === b.opening && cash.existingUse[i] === (i ? "0" : String(due)))) throw unavailable();
  // The restatement and prior exposure are already in the owner ledger.
  // They survive cancellation. Reserve only incremental unconditional cost.
  const selected = portfolio.plan.assessment.selected;
  const offer = b.offers.find(o => o.id === selected.id);
  if (!offer || offer.termRef !== selected.termRef || now >= b.originalDeadline ||
      (offer.routes === "one" && (!b.answer || now >= b.answer.expiresAt))) throw unavailable();
  const entry = BigInt(offer.upfront) + (offer.routes === "one" ? BigInt(b.answer!.fee) : 0n);
  const fixed = offer.obligation === "FIXED" ? offer.deferred : "0";
  const funding = [String(entry), "0", fixed, "0", "0"];
  if (!sameAllocationRef(selected.funding, [String(entry + BigInt(b.amendment)), "0", fixed, "0", "0"]))
    throw unavailable();
  const increment = allocationSchedule([cash],4);
  increment.set(cash.resourceId,funding.map(allocationDerivedQuantity));
  const prior = reviewedExposure(outstanding,cash.resourceId);
  const check = verifyCanonicalResourceSchedules({ horizon: cash.horizon, resources: [cash],
    knowledgeAt: new Date(now).toISOString(), outstanding: prior, paths: [{ id: "unconditional-cash", increment }] });
  const envelope = check.envelopes[0]!;
  if (!check.feasible || !sameAllocationRef(envelope.quantities,funding) ||
      !sameAllocationRef(envelope.minimumQuantities,funding)) throw unavailable();
  return { envelope, witnesses: check.witnesses, competing: prior.length,
    amount: String(funding.reduce((sum,x) => sum + BigInt(x),0n)) };
}
