import { z } from "zod";
import { canonicalJson, sha256 } from "../planning/src/canonical";

// A read projection, not a new approval, settlement or finance owner. Frozen
// evidence is content-addressed without hashing JSONB's incidental key order.
const hex = z.string().regex(/^[a-f0-9]{64}$/);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const minor = z.string().regex(/^(0|[1-9]\d{0,29})$/);
const currency = z.string().regex(/^[A-Z]{3}$/);
const id = z.uuid();
const key = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const scope = z.object({
  operatingEntityId: key, servicePeriodStart: z.iso.date(), servicePeriodEndExclusive: z.iso.date(),
}).strict().refine(s => s.servicePeriodStart < s.servicePeriodEndExclusive);
const allocation = z.object({ owner: z.literal("S5"), id: z.string().min(1), version: z.string().min(1), contentDigest: hex }).strict();
const exactUtc = z.iso.datetime({ precision: 6 });
const binding = z.object({
  tenantId: id, workId: id, actionId: id, effectId: id, effectHash: hex, originalDeadlineAt: exactUtc,
  planRevisionId: id, materialEventId: id, sourceVersionId: id, decisionDigest: digest,
  exposureMinor: minor, currency,
});
const terms = z.object({
  operationName: z.literal("exercise_eligibility_distribution"), provider: z.literal("eligibility_distribution_test"), integrationId: id,
  planRevisionId: id, documentId: id, versionId: id, sourceByteSha256: hex, decisionDigest: digest,
  contractId: key, currency, grossMinor: minor, costMinor: minor, rebateScope: scope,
  testCapacity: allocation.optional(),
});
const read = z.object({
  operationId: id, operationKey: z.string().min(1), integrationId: id, checkedAt: exactUtc,
  evidence: z.object({
    tenantId: id, businessEffectId: id, integrationId: id, externalId: id,
    provider: z.literal("eligibility_distribution_test"), externalObjectType: z.literal("portfolio_service_rebate_credit"),
    classification: z.literal("present"), observedAt: z.iso.datetime(), mismatches: z.array(z.unknown()).max(0),
    evidence: z.object({ mechanism: z.literal("read_after_write") }),
    observed: z.object({
      effectId: id, effectHash: hex, decisionDigest: digest, contractId: key, currency, grossMinor: minor,
      costMinor: minor, rebateScope: scope, status: z.literal("credit_posted"), postedCreditMinor: minor, creditPostedOn: z.iso.date(),
    }),
  }),
});

/** Called only for facts read together from the signed Work projection. A
 * historical/unsupported row still appears in the usual history; missing root
 * evidence must not be turned into an exact prepared action or verified receipt. */
export function projectSupplierCredit(row: Record<string, unknown>, bound: unknown, proof: unknown) {
  const base = binding.safeParse(row), parsed = terms.safeParse(bound);
  if (!base.success || !parsed.success) return { preparedAction: null, verifiedReceipt: null };
  const { exposureMinor, ...original } = base.data, t = parsed.data;
  if (original.sourceVersionId !== t.versionId || original.planRevisionId !== t.planRevisionId
      || original.decisionDigest !== t.decisionDigest || original.currency !== t.currency || exposureMinor !== t.grossMinor) {
    return { preparedAction: null, verifiedReceipt: null };
  }
  // The profile digest and allocation are execution constraints, not fields in
  // the destination's POST. This hash is exactly the request bytes' canonical
  // JSON identity, not a hash of the effect summary or provider acknowledgement.
  const request = {
    effectId: original.effectId, effectHash: original.effectHash, decisionDigest: original.decisionDigest,
    contractId: t.contractId, currency: t.currency, grossMinor: t.grossMinor, costMinor: t.costMinor, rebateScope: t.rebateScope,
  };
  const preparedAction = {
    schema: "finnor.supplier-credit-preparation.v1" as const, ...original,
    documentId: t.documentId, sourceByteSha256: t.sourceByteSha256, contractId: t.contractId, grossMinor: t.grossMinor,
    costMinor: t.costMinor, rebateScope: t.rebateScope, allocation: t.testCapacity ?? null, operationName: t.operationName,
    provider: t.provider, integrationId: t.integrationId, requestDigest: sha256(request),
  };
  const observed = read.safeParse(proof), approval = z.object({ commandId: id, approvedAt: exactUtc, settledAt: exactUtc }).safeParse(row);
  if (!observed.success || !approval.success) return { preparedAction, verifiedReceipt: null };
  const { evidence, integrationId, operationId, operationKey, checkedAt } = observed.data, { observed: credit } = evidence;
  // Match the original retained observation, not a later read or an editable
  // objective summary. Both sides of the read must match the reviewed effect.
  const expected = { ...request, status: "credit_posted", postedCreditMinor: t.grossMinor };
  const { creditPostedOn, ...actual } = credit;
  const witness = (proof as { evidence: Record<string, unknown> }).evidence;
  const instant = evidence.observedAt.match(/^(.+?)(?:\.(\d{1,6}))?Z$/);
  const observedUtc = instant && `${instant[1]}.${(instant[2] ?? "").padEnd(6, "0")}Z`;
  if (evidence.tenantId !== original.tenantId || evidence.businessEffectId !== original.effectId || evidence.externalId !== original.effectId
      || integrationId !== t.integrationId || integrationId !== evidence.integrationId || observedUtc !== checkedAt || checkedAt < approval.data.approvedAt
      || approval.data.approvedAt >= original.originalDeadlineAt || checkedAt > approval.data.settledAt
      || canonicalJson(witness.expected) !== canonicalJson(expected) || canonicalJson(actual) !== canonicalJson(expected)
      || creditPostedOn < t.rebateScope.servicePeriodEndExclusive || creditPostedOn > checkedAt.slice(0, 10)) {
    return { preparedAction, verifiedReceipt: null };
  }
  const receipt = {
    schema: "finnor.supplier-credit-readback.v1" as const, ...original, ...approval.data,
    documentId: t.documentId, sourceByteSha256: t.sourceByteSha256, allocation: preparedAction.allocation, requestDigest: preparedAction.requestDigest,
    contractId: credit.contractId, ...credit.rebateScope, postedCreditMinor: credit.postedCreditMinor, creditPostedOn,
    classification: evidence.classification, provider: evidence.provider, integrationId, externalObjectType: evidence.externalObjectType,
    externalId: evidence.externalId, operationId, operationKey, observedAt: checkedAt, readbackDigest: sha256(witness),
  };
  return { preparedAction, verifiedReceipt: { ...receipt, receiptDigest: sha256(receipt) } };
}
