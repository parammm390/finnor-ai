// L6. Disposable conditional supplier contract. The issuer and the independent
// readback key are pinned outside the request. Neither grants Work authority.
import { createPublicKey, verify } from "node:crypto";
import { z } from "zod";
import { canonicalJson, sha256 } from "../../planning/src/canonical";

const instant = z.iso.datetime({ precision: 3 });
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const signature = z.string().regex(/^[A-Za-z0-9+/]{86}==$/);
const publicKey = z.string().regex(/^MCowBQYDK2VwAyEA[A-Za-z0-9+/]{43}=$/);
// S5 signs the full demand, supplier and treasury cut independently. The
// destination sees just its binding, an answer entitlement and the selected
// term. Never infer that an ordinary one-slot grant also includes dated cash.
const reference = z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/);
export const supplierPortfolio = z.object({
  cutDigest: z.string().regex(/^[a-f0-9]{64}$/), collectionRight: z.string().regex(/^[a-f0-9]{64}$/),
  selectedId: reference, termRef: reference, route: z.enum(["A", "B"]), answerRef: reference,
  answerBy: z.number().int().positive().max(8_640_000_000_000_000),
  originalDeadlineAt: z.iso.datetime({ offset:true }),
}).strict();
export type SupplierPortfolio = z.infer<typeof supplierPortfolio>;
const historicalRight = z.object({
  schema: z.literal("finnor.conditional-rebate.v1"), subject: digest,
  revision: z.uuid(), issuedAt: instant, receivedAt: instant, answerBy: instant, acceptBefore: instant,
  issuer: publicKey, witness: publicKey, signature, portfolio: supplierPortfolio.optional(),
}).strict();
const precise = z.union([instant, z.iso.datetime({ precision: 6 })]);
export const supplierAnswer = z.object({
  schema: z.literal("finnor.rebate-answer.v1"), question: digest, authority: publicKey,
  affirmed: z.boolean(), issuedAt: instant, signature,
}).strict();
const bindingRight = historicalRight.extend({
  schema: z.literal("finnor.conditional-rebate.v2"), answer: supplierAnswer, originalDeadlineAt: instant,
}).strict();
export const supplierRight = z.discriminatedUnion("schema", [historicalRight, bindingRight]);
export type Right = z.infer<typeof supplierRight>;
export type Answer = z.infer<typeof supplierAnswer>;

export function supplierQuestion(subject: string, answerBy: string, originalDeadlineAt: string) {
  return sha256({ schema: "finnor.rebate-question.v1", purpose: "confirm_service_credit", subject, answerBy, originalDeadlineAt });
}

// JS timestamps and SQL instants have different precision. Never round a
// strict upper bound or compare a trailing Z with a fractional digit.
function micros(t: string) {
  if (!precise.safeParse(t).success) return null;
  return t.length === 24 ? t.slice(0, -1) + "000Z" : t;
}

function authentic(key: string, body: unknown, encoded: string) {
  try {
    const signer = createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" });
    const raw = Buffer.from(encoded, "base64");
    return signer.asymmetricKeyType === "ed25519" && raw.toString("base64") === encoded
      && signer.export({ format: "der", type: "spki" }).toString("base64") === key
      && verify(null, Buffer.from(canonicalJson(body)), signer, raw);
  } catch { return false; }
}

export function authenticSupplierRight(value: unknown): value is Right {
  const parsed = supplierRight.safeParse(value);
  if (!parsed.success) return false;
  const { signature, ...terms } = parsed.data;
  if (terms.issuer === terms.witness || terms.issuedAt > terms.receivedAt || terms.receivedAt > terms.answerBy
      || terms.receivedAt >= terms.acceptBefore || !authentic(terms.issuer, terms, signature)) return false;
  if (terms.schema === "finnor.conditional-rebate.v1") return true;
  if (terms.portfolio && (terms.portfolio.originalDeadlineAt !== terms.originalDeadlineAt
      || Date.parse(terms.acceptBefore) > terms.portfolio.answerBy)) return false;
  const { signature: answerSignature, ...answer } = terms.answer;
  return answer.affirmed && answer.authority !== terms.issuer && answer.authority !== terms.witness
    && answer.question === supplierQuestion(terms.subject, terms.answerBy, terms.originalDeadlineAt)
    && answer.issuedAt <= terms.issuedAt && terms.answerBy <= terms.originalDeadlineAt
    && terms.acceptBefore <= terms.originalDeadlineAt && authentic(answer.authority, answer, answerSignature);
}

export function supplierRightForWork(config: unknown, subject: {
  workId: string; tenantId: string; principalId: string; integrationId: string; documentId: string;
  versionId: string; sourceByteSha256: string; contractId: string; currency: string; grossMinor: string;
  costMinor: string; rebateScope: unknown; testCapacity: unknown; providerProfileDigest: string;
}, now: string) {
  // Legacy profiles continue to exercise only the original unconditional test
  // agreement. In conditional mode a missing Work entry is a refusal.
  const profile = z.object({ supplierRightByWork: z.record(z.uuid(), supplierRight).optional() }).safeParse(config);
  if (!profile.success) return { ok: false } as const;
  const entries = profile.data.supplierRightByWork;
  const answerKey = process.env.FINNOR_DISPOSABLE_SUPPLIER_ANSWER;
  const witnessKey = process.env.FINNOR_DISPOSABLE_SUPPLIER_WITNESS;
  const required = answerKey !== undefined || witnessKey !== undefined;
  if (!entries) return required ? { ok: false } as const : { ok: true, right: undefined } as const;
  const right = entries[subject.workId], at = micros(now);
  if (!right || !at || !subject.testCapacity || !subject.rebateScope || Object.keys(entries).length > 64
      || process.env.NODE_ENV === "production" || right.issuer !== process.env.FINNOR_DISPOSABLE_SUPPLIER_ISSUER
      || (right.portfolio && (at >= micros(new Date(right.portfolio.answerBy).toISOString())!
        || Date.parse(now) >= Date.parse(right.portfolio.originalDeadlineAt)))
      || right.subject !== sha256(subject) || micros(right.receivedAt)! > at || at >= micros(right.acceptBefore)!
      || (right.schema === "finnor.conditional-rebate.v2"
        ? right.answer.authority !== answerKey || right.witness !== witnessKey : required)
      || !authenticSupplierRight(right)) return { ok: false } as const;
  return { ok: true, right } as const;
}

const proof = z.object({
  schema: z.literal("finnor.conditional-result.v1"), rightDigest: digest, requestDigest: digest,
  attemptId: z.uuid(), invocationId: z.uuid(), decidedAt: instant, signature,
}).strict();
const boundProof = proof.extend({
  schema: z.literal("finnor.conditional-result.v2"), dispatchedAt: precise, acceptBefore: precise,
}).strict();
const closed = z.object({
  status: z.literal("closed_unaccepted"), effectId: z.uuid(), effectHash: z.string().regex(/^[a-f0-9]{64}$/),
  keyPermanentlyClosed: z.literal(true), reason: z.enum(["withdrawn", "expired", "refused"]),
}).strict();

export type SupplierAttempt = {
  attemptId: string;
  invocationId: string;
  dispatchedAt: string;
  deadline: string;
};

/** A negative is evidence of a permanently closed destination key, never an
 * instruction to release S5 capacity. Missing, stale and unsigned reads cannot
 * settle. The witness covers the actual state, including contradictory amounts. */
export function verifySupplierResult(right: Right, request: { effectId: string; effectHash: string },
  marker: SupplierAttempt, observation: Record<string, unknown>, observedAt: string) {
  const { supplierProof, ...state } = observation;
  // Historical observation uses the custody keys sealed in the approved
  // effect, never a new issuer from today's mutable integration profile.
  if (!authenticSupplierRight(right)) return false;
  const parsed = right.schema === "finnor.conditional-rebate.v2"
    ? boundProof.safeParse(supplierProof) : proof.safeParse(supplierProof);
  if (!parsed.success || state.effectId !== request.effectId || state.effectHash !== request.effectHash) return false;
  const { signature, ...cut } = parsed.data;
  // PostgreSQL exposes both bounds as UTC with six fractional places.
  const decided = micros(cut.decidedAt)!, sent = micros(marker.dispatchedAt), until = micros(marker.deadline);
  const seen = micros(observedAt);
  if (!sent || !until || !seen || sent < micros(right.receivedAt)! || sent >= until
      || (cut.schema === "finnor.conditional-result.v2" &&
        (micros(cut.dispatchedAt) !== sent || micros(cut.acceptBefore) !== until || until > micros(right.acceptBefore)!))) return false;
  if (cut.rightDigest !== sha256(right) || cut.requestDigest !== sha256(request)
      || cut.attemptId !== marker.attemptId || cut.invocationId !== marker.invocationId
      || decided < sent || decided > seen
      || !authentic(right.witness, { ...cut, state }, signature)) return false;
  if (state.status === "closed_unaccepted") return closed.safeParse(state).success;
  return state.status === "credit_posted" && cut.decidedAt < right.acceptBefore && decided < until
    && (!right.portfolio || (Date.parse(cut.decidedAt) < right.portfolio.answerBy
      && Date.parse(cut.decidedAt) < Date.parse(right.portfolio.originalDeadlineAt)));
}
