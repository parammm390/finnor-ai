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
export type DiscoveryExplanation = {
  member: string; family: DiscoveryFamily; owner: string; reason: string;
  status: Exclude<DiscoveryDisposition, "duplicate">;
  expiresAt: number; evidence: EconomicRef[]; acceptanceDigest?: string; missing: ObservationGap | null;
  valueMinor: string | null; downsideMinor: string | null;
  service?: {
    clause: string; obligation: "unknown" | "open" | "accepted"; due: number | null;
    slots: number[]; displacedMinor: string | null; creditExposureMinor: string | null;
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
  dispositions: { member: string; disposition: DiscoveryDisposition }[];
  coverage: { offered: number; origins: number; duplicates: number; investigated: number;
    eligible: number; excluded: number; outstanding: number; holes: string[];
    cursor: number | null; remainingMs: number; remainingReviews: number };
  withdrawn: { revision: string; pending: "cancel-dependent-only"; attempted: "reconcile" }[];
  nextWake: number; permittedAction: "internal-review-only"; authorityGranted: false;
};
