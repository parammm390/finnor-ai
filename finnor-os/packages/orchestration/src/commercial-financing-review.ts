import { sha256 } from "@finnor/planning";
import type { TenantContext } from "@finnor/shared-types";
import { readWorkFinancialEvidence } from "@finnor/private-equity/src/document-financial-review";
import type { CoverageReaders } from "@finnor/private-equity/src/financial-evidence";
import { reviewFinancingChange } from "./commercial-origination";
import { readCommercialReview } from "./commercial-review";

type Link = Parameters<typeof reviewFinancingChange>[0];
type Owners = Pick<Parameters<typeof reviewFinancingChange>[2], "term"> & {
  readPinnedLink(ctx: TenantContext, workId: string): Promise<Link | null>;
  coverage: CoverageReaders;
};
const metrics = ["grossDebt", "nettedCash", "baseEbitda", "supportedAdditions", "eligibleCharges"] as const;

export async function readCommercialFinancingReview(ctx: TenantContext, workId: string, owners: Owners, signal?: AbortSignal) {
  if (!ctx.employeeId || ctx.employeeId !== ctx.userId) return null;
  const link = await owners.readPinnedLink(ctx, workId);
  if (!link) return null;
  const { mandate, pins } = link;
  if (mandate.tenantId !== ctx.tenantId || mandate.principalId !== ctx.employeeId || mandate.workId !== workId
      || mandate.evidenceWorkId === workId) return null;
  const deadline = Math.min(mandate.originalDeadline, mandate.optionDeadline, mandate.expires);
  const linkDigest = sha256(link);
  const readActive = async () => {
    signal?.throwIfAborted();
    const active = await readCommercialReview(ctx, workId, signal);
    if (!active || active.workInputId !== mandate.workInputId || active.decisionDigest !== mandate.decisionId
        || active.authorityRevision !== mandate.rightsRevision || Date.parse(active.deadlineAt) !== mandate.originalDeadline
        || Date.now() >= deadline) return null;
    return active;
  };
  const readEvidence = async () => {
    const result = await Promise.all(metrics.map(async metric => {
      const pin = pins[metric];
      if (!pin || pin.metric !== metric) return null;
      const read = await readWorkFinancialEvidence({ auth: ctx }, mandate.evidenceWorkId,
        { metric, basis: pin.basis, deadline }, owners.coverage, signal);
      if (read.scope.workId !== mandate.evidenceWorkId || read.scope.rightsRevision !== mandate.rightsRevision
          || sha256({ metric: read.scope.question.metric, basis: read.scope.question.basis,
            reviewBindingDigest: read.reviewBindingDigest }) !== sha256(pin)) return null;
      return [metric, read] as const;
    }));
    if (result.some(item => !item)) return null;
    return Object.fromEntries(result.filter(item => item !== null)) as Parameters<typeof reviewFinancingChange>[1];
  };
  const active = await readActive();
  if (!active) return null;
  const reads = await readEvidence();
  if (!reads) return null;
  const result = reviewFinancingChange(link, reads, { term: owners.term, now: Date.now,
    current: candidate => sha256(candidate) === linkDigest });
  if (!result) return null;
  const refreshedReads = await readEvidence();
  const currentLink = await owners.readPinnedLink(ctx, workId);
  const currentActive = await readActive();
  if (!currentLink || sha256(currentLink) !== linkDigest || currentActive?.planRevisionId !== active.planRevisionId
      || !refreshedReads || sha256(refreshedReads) !== sha256(reads) || Date.now() >= result.latestExclusive) return null;
  return result;
}
