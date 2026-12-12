// L6. Disposable conditional supplier contract. The issuer and the independent
// readback key are pinned outside the request. Neither grants Work authority.
import { createPublicKey, verify } from "node:crypto";
import { z } from "zod";
import { canonicalJson, sha256 } from "../../planning/src/canonical";

const instant = z.iso.datetime({ precision: 3 });
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const signature = z.string().regex(/^[A-Za-z0-9+/]{86}==$/);
const publicKey = z.string().regex(/^MCowBQYDK2VwAyEA[A-Za-z0-9+/]{43}=$/);
export const supplierRight = z.object({
  schema: z.literal("finnor.conditional-rebate.v1"), subject: digest,
  revision: z.uuid(), issuedAt: instant, receivedAt: instant, answerBy: instant, acceptBefore: instant,
  issuer: publicKey, witness: publicKey, signature,
}).strict();
type Right = z.infer<typeof supplierRight>;

function authentic(key: string, body: unknown, encoded: string) {
  try {
    const signer = createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" });
    const raw = Buffer.from(encoded, "base64");
    return signer.asymmetricKeyType === "ed25519" && raw.toString("base64") === encoded
      && signer.export({ format: "der", type: "spki" }).toString("base64") === key
      && verify(null, Buffer.from(canonicalJson(body)), signer, raw);
  } catch { return false; }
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
  if (!entries) return { ok: true, right: undefined } as const;
  const right = entries[subject.workId];
  if (!right || !subject.testCapacity || !subject.rebateScope || Object.keys(entries).length > 64
      || process.env.NODE_ENV === "production" || right.issuer !== process.env.FINNOR_DISPOSABLE_SUPPLIER_ISSUER
      || right.issuer === right.witness || right.subject !== sha256(subject)
      || right.issuedAt > right.receivedAt || right.receivedAt > now || right.receivedAt > right.answerBy
      || now >= right.acceptBefore) return { ok: false } as const;
  const { signature, ...terms } = right;
  return authentic(right.issuer, terms, signature) ? { ok: true, right } as const : { ok: false } as const;
}

const proof = z.object({
  schema: z.literal("finnor.conditional-result.v1"), rightDigest: digest, requestDigest: digest,
  attemptId: z.uuid(), invocationId: z.uuid(), decidedAt: instant, signature,
}).strict();
const closed = z.object({
  status: z.literal("closed_unaccepted"), effectId: z.uuid(), effectHash: z.string().regex(/^[a-f0-9]{64}$/),
  keyPermanentlyClosed: z.literal(true), reason: z.enum(["withdrawn", "expired", "refused"]),
}).strict();

export interface SupplierAttempt {
  attemptId: string;
  invocationId: string;
  dispatchedAt: string;
  deadline: string;
}

/** A negative is evidence of a permanently closed destination key, never an
 * instruction to release S5 capacity. Missing, stale and unsigned reads cannot
 * settle. The witness covers the actual state, including contradictory amounts. */
export function verifySupplierResult(right: Right, request: { effectId: string; effectHash: string },
  marker: SupplierAttempt, observation: Record<string, unknown>, observedAt: string) {
  const { supplierProof, ...state } = observation;
  const parsed = proof.safeParse(supplierProof);
  if (!parsed.success || state.effectId !== request.effectId || state.effectHash !== request.effectHash) return false;
  const { signature, ...cut } = parsed.data;
  // PostgreSQL exposes both bounds as UTC with six fractional places.
  const decided = cut.decidedAt.slice(0, -1) + "000Z";
  if (cut.rightDigest !== sha256(right) || cut.requestDigest !== sha256(request)
      || cut.attemptId !== marker.attemptId || cut.invocationId !== marker.invocationId
      || decided < marker.dispatchedAt || cut.decidedAt > observedAt
      || !authentic(right.witness, { ...cut, state }, signature)) return false;
  if (state.status === "closed_unaccepted") return closed.safeParse(state).success;
  return state.status === "credit_posted" && cut.decidedAt < right.acceptBefore && decided < marker.deadline;
}
