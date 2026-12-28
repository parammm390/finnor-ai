import type { EconomicRef } from "./economic-attribution";

// Private, pre-selection projections. All instants are UTC epoch milliseconds.
// Amounts are integer minor units under the single explicit basis of the set.
export type DiscoveryFamily = "service" | "revenue" | "spending" | "contract" | "financing" | "acquisition";
export type DiscoveryDisposition = "eligible" | "duplicate" | "excluded" | "pending" | "denied" | "expired" | "refused" | "unfinished";
export type ObservationGap = {
  owner: string; permission: "read"; field: string; expiresAt: number;
  check?: { method: string; waitMs: number; reviewMs: number; costMinor: string;
    breakEvenStrictlyAbove: { numerator: string; denominator: string } | null };
};
export type DiscoveryRequest = Required<ObservationGap> & {
  origin: string; revision: string; decision: "verify-upside" | "resolve-coverage";
};
export type DiscoveryExplanation = {
  member: string; family: DiscoveryFamily; owner: string; reason: string;
  status: Exclude<DiscoveryDisposition, "duplicate">;
  expiresAt: number; evidence: EconomicRef[]; acceptanceDigest?: string; missing: ObservationGap | null;
  valueMinor: string | null; downsideMinor: string | null;
  service?: {
    clause: string; obligation: "unknown" | "open" | "accepted"; due: number | null;
    slots: number[]; displacedMinor: string | null; creditExposureMinor: string | null;
    // Incremental scheduling room after preserving every existing commitment.
    interaction?: { ordinaryMinor: string; capacityOnlyMinor: string; termsOnlyMinor: string;
      togetherMinor: string; jointOnly: boolean };
    options: { step: "wait" | "check-amendment" | "internal-readiness" | "stage" | "seek-extension";
      status: "blocked" | "review-only" | "conditional" | "covered"; condition: string }[];
  };
};
export type DiscoveryRow = {
  origin: string; entityId: string; overlap: string; revision: string; dependency: string;
  status: Exclude<DiscoveryDisposition, "duplicate">; reason: string; owner: string;
  explanations: DiscoveryExplanation[]; expiresAt: number; stopRule: string;
  resourceUse: { crewSlots: number[]; reviewOnly: true };
  range: { lowerMinor: string; upperMinor: string } | null;
  // A change is a request to invalidate a pending selection, never a retry.
  supersedes: string | null;
};
export type OpportunitySetV1 = {
  schema: "opportunity-set.v1"; model: "commercial-discovery.v1";
  setDigest: string; cutDigest: string; scopeDigest: string; rosterDigest: string;
  inputsDigest: string; knowledgeAt: number;
  basis: { currency: string; scale: number; periodStart: number; periodEnd: number };
  rows: DiscoveryRow[]; candidates: string[]; exclusions: string[];
  evidenceRequests: DiscoveryRequest[];
  dispositions: { member: string; disposition: DiscoveryDisposition }[];
  coverage: { offered: number; origins: number; duplicates: number; investigated: number;
    eligible: number; excluded: number; outstanding: number; holes: string[];
    cursor: number | null; remainingMs: number; remainingReviews: number };
  withdrawn: { revision: string; pending: "cancel-dependent-only"; attempted: "reconcile" }[];
  nextWake: number; permittedAction: "internal-review-only"; authorityGranted: false;
};

/** Owner-resolved decision. Independent review clears consideration only. */
export type OpportunityReview = {
  scopeDigest: string; cutDigest: string; revision: string;
  reviewedAt: number; expiresAt: number; receipt: EconomicRef;
};

export type OpportunityHandoffV1 = {
  schema: "opportunity-handoff.v1"; setDigest: string; cutDigest: string; scopeDigest: string;
  basis: OpportunitySetV1["basis"]; nextWake: number; authorityGranted: false;
  selection: (Pick<DiscoveryRow, "origin" | "entityId" | "revision" | "overlap" | "range" | "stopRule"> & {
    crewSlots: number[]; expiresAt: number; review: EconomicRef })[];
  operator: (Pick<DiscoveryRow, "origin" | "revision" | "status" | "reason" | "owner"> & {
    obligation: "open" | "accepted" | "unknown" | null; missing: ObservationGap | null })[];
  comparison: (Pick<DiscoveryRow, "origin" | "revision" | "overlap" | "supersedes"> & {
    estimate: DiscoveryRow["range"]; recognition: "unverified" })[];
  withdrawn: OpportunitySetV1["withdrawn"];
};
