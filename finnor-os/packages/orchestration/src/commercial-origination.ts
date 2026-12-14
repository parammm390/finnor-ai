import type { readBilateral } from "@finnor/private-equity/src/bilateral-opportunities/api";

type Read = Awaited<ReturnType<typeof readBilateral>>;
type Projection = Pick<Read, "programmeId" | "workId" | "workRevision" | "originalDeadline" | "status">
  & { artifacts: (Pick<Read["artifacts"][number], "artifactId" | "workRef" | "workRevision" | "originationClass"
        | "contentDigest" | "validityAndExpiry" | "knowledgeTime">
      & { terms: { companyId: string } })[];
    frozenCut: Pick<NonNullable<Read["frozenCut"]>, "eligibleCompanyIds"> | null;
    candidates: Pick<Read["candidates"][number], "company_id" | "disposition" | "artifact_id">[] };
type Effort = {
  sourcingMs: number; diligenceMs: number; reviewMs: number; recoveryMs: number;
  remoteCalls: number; toolUnits: number; modelTokens: number;
};
type Offer = {
  companyId: string; economicUnit: string; eligible: boolean;
  disposition: "offered" | "denied" | "expired" | "refused" | "displaced" | "unfinished";
  effort: Effort;
};

/** The outer roster (including missing reads) and canonical alias map must
 * come from the independent evaluator for ONE authorized mandate and window.
 * Neither a V1 artifact nor a model can supply the acceptance denominator. */
export function reconcileOrigination(
  roster: readonly Offer[], read: Projection | null,
  acceptedByOwner: (unit: string, artifactId: string, workId: string, workRevision: string, digest: string) =>
    { receipt: string; acceptedAt: string } | null,
) {
  if (!roster.length || roster.length > 4096) throw new RangeError("Unsupported roster");
  const effort: Effort = { sourcingMs: 0, diligenceMs: 0, reviewMs: 0, recoveryMs: 0,
    remoteCalls: 0, toolUnits: 0, modelTokens: 0 };
  const units = new Map<string, Offer[]>();
  const identity = new Map<string, string>();
  for (const offer of roster) {
    if (!offer.economicUnit || !offer.companyId || (identity.has(offer.companyId)
        && identity.get(offer.companyId) !== offer.economicUnit)) throw new Error("Unresolved economic identity");
    identity.set(offer.companyId, offer.economicUnit);
    for (const field of Object.keys(effort) as (keyof Effort)[]) {
      const n = offer.effort[field];
      if (!Number.isSafeInteger(n) || n < 0 || !Number.isSafeInteger(effort[field] + n)) throw new Error("Missing or invalid charge");
      effort[field] += n;
    }
    const list = units.get(offer.economicUnit) ?? [];
    list.push(offer);
    units.set(offer.economicUnit, list);
  }
  const cut = new Set(read?.frozenCut?.eligibleCompanyIds);
  const artifacts = new Map(read?.artifacts.map(a => [a.artifactId, a]));
  const candidates = new Map(read?.candidates.map(c => [c.company_id, c]));
  if (artifacts.size !== (read?.artifacts.length ?? 0) || [...cut].some(id => !identity.has(id)) || [...candidates.keys()].some(id => !cut.has(id))
      || candidates.size !== (read?.candidates.length ?? 0)) throw new Error("Unreconciled roster");
  const seen = new Set<string>();
  const decisions = [...units].map(([unit, offers]) => {
    let receipt: string | null = null;
    const eligible = offers.some(o => o.eligible);
    const attempts = offers.map(o => {
      const row = candidates.get(o.companyId);
      const artifact = row?.artifact_id && artifacts.get(row.artifact_id);
      if (o.eligible && o.disposition === "offered" && !receipt && read && read.status === "COMPLETE"
          && artifact && artifact.terms.companyId === o.companyId && artifact.workRef === read.workId
          && artifact.workRevision === read.workRevision && artifact.originationClass === "CREATED_BILATERAL"
          && row?.disposition === "QUALIFIED" && row.artifact_id) {
        const value = acceptedByOwner(unit, row.artifact_id, read.workId, read.workRevision, artifact.contentDigest);
        if (value?.receipt && !seen.has(value.receipt)) {
          const at = Date.parse(value.acceptedAt);
          if (Date.parse(artifact.knowledgeTime) <= at && Date.parse(artifact.validityAndExpiry.validFrom) <= at
              && at < Math.min(Date.parse(read.originalDeadline), Date.parse(artifact.validityAndExpiry.expiresAt))) {
            seen.add(value.receipt);
            receipt = value.receipt;
          }
        }
      }
      return { disposition: o.disposition, ownerState: row?.disposition ?? "unobserved" };
    });
    return { unit, eligible, attempts, receipt, missed: eligible && !receipt };
  });
  return { offered: roster.length, duplicates: roster.length - units.size, decisions, effort,
    accepted: decisions.filter(d => d.receipt).length, missed: decisions.filter(d => d.missed).length,
    reviewHours: effort.reviewMs / 3_600_000,
    totalPersonHours: (effort.sourcingMs + effort.diligenceMs + effort.reviewMs + effort.recoveryMs) / 3_600_000 };
}
