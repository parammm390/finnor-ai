import type { FinancialSemantics } from "./evidence-execution";

/** Diligence assertions under the existing workbook and signed register.
 * A source role names who can resolve a gap. It confers no permissions. */
export type OperatingOwner = "commercial" | "operations" | "billing" | "treasury" | "procurement" |
  "supplier" | "payables" | "controller" | "customer" | "register";
export type OperatingUnit = "USD-cent/service-unit" | "service-unit" | "USD-cent" | "basis-point" | "indicator" | "hour";
export const operatingFields = {
  contractUnitPrice: ["commercial", "USD-cent/service-unit"],
  orderedUnits: ["commercial", "service-unit"],
  offeredWindowEnd: ["commercial", "hour"],
  acceptedWindowEnd: ["customer", "hour"],
  acceptedAmendmentUnitPrice: ["commercial", "USD-cent/service-unit"],
  fulfilledUnits: ["operations", "service-unit"],
  invoiceUnitPrice: ["billing", "USD-cent/service-unit"],
  invoiceCredit: ["billing", "USD-cent"],
  collectedCash: ["treasury", "USD-cent"],
  serviceReceipt: ["treasury", "USD-cent"],
  agreedRebateBps: ["procurement", "basis-point"],
  eligiblePurchase: ["procurement", "USD-cent"],
  acceptedSupplierCredit: ["supplier", "USD-cent"],
  payableApplication: ["payables", "USD-cent"],
  signedAgreement: ["commercial", "indicator"],
  siteReady: ["operations", "indicator"],
  powerReady: ["operations", "indicator"],
  equipmentReady: ["operations", "indicator"],
  resourceReserved: ["operations", "indicator"],
  customerReady: ["customer", "indicator"],
  activated: ["operations", "indicator"],
  serviceTelemetry: ["operations", "indicator"],
  customerAccepted: ["customer", "indicator"],
  controllerPolicyApproved: ["controller", "indicator"],
  bookedService: ["controller", "USD-cent"],
  postedCredit: ["controller", "USD-cent"],
  ordinaryRevenue: ["controller", "USD-cent"],
  incrementalCost: ["controller", "USD-cent"],
  comparisonAccepted: ["controller", "indicator"],
} as const satisfies Record<string, readonly [OperatingOwner, OperatingUnit]>;

export type OperatingMetric = keyof typeof operatingFields;
export type OperatingAmount = { minor: string; currency: "USD"; scale: 2 };
export type OperatingFact = {
  metric: OperatingMetric;
  owner: "S1_BOUND_DOCUMENT_VERSION";
  documentId: string;
  versionId: string;
  revision: number;
  supersedes: string | null;
  sha256: string;
  occurrence: string;
  anchor: { sheet: string; cell: string };
  basis: FinancialSemantics;
  recordedAt: string;
  learnedAt: string;
  quantity: string;
  unit: OperatingUnit;
  sourceMetric?: string;
  origin?: string;
  committedAt?: string;
  amount?: OperatingAmount;
};

export type OperatingDecision = "billingDifference" | "grossInvoice" | "openReceivable" |
  "expectedRebate" | "unacceptedRebate" | "unappliedCredit" | "netPosting" | "illustrativeContribution" |
  "serviceReadiness" | "windowAmendment" | "observedService" | "receiptDifference";
export type OperatingResult = {
  decision: OperatingDecision;
  kind: "amount" | "evidence";
  status: "KNOWN" | "UNKNOWN" | "DISPUTED" | "HELD";
  amount: OperatingAmount | null;
  requires: OperatingMetric[];
  occurrences: string[];
  dependencyDigest: string;
};
/** Role totals count a posting once while retaining every native witness.
 * A conflicted field has no reported total. Missing roles have no entry. */
export type OperatingReconciliation = {
  metric: OperatingMetric;
  owner: OperatingOwner;
  unit: OperatingUnit;
  originCount: number;
  occurrences: string[];
  quantity: string | null;
  amount: OperatingAmount | null;
};
export type OperatingObservation = {
  decision: OperatingDecision;
  reason: "MISSING" | "CONFLICT" | "REJECTED" | "SUBCENT" | "COVERAGE" | "INCONSISTENT";
  missing: OperatingMetric[];
  owner: OperatingOwner;
  by: number;
  /** Each field names its own accountable role when several feeds are missing. */
  inputs: { metric: OperatingMetric; owner: OperatingOwner; unit: OperatingUnit }[];
};
export type OperatingRange = {
  sheet: string; firstRow: number; lastRow: number; missing: Array<{ first: number; last: number }>;
};
export type OperatingSource = {
  documentId: string; versionId: string; sha256: string; supersedes: string | null;
  revision: string; key: string; learnedAt: string; range: OperatingRange | null;
  complete: boolean; occurrences: number;
  recordedAt: string; committedAt: string; timeZone: "UTC";
  /** From recording to first committed, bound visibility. Upstream lag is unknown. */
  visibilityLagMs: number;
};
export type OperatingReference = {
  bindingDigest: string; scopeDigest: string; cutDigest: string; decision: OperatingDecision;
  dependencyDigest: string; sourceKeys: string[]; rightsRevision: number;
};
export type OperatingDependent = {
  kind: "discovery" | "selection" | "assessment";
  id: string;
  pin: OperatingReference;
};
export interface OperatingCutV1 {
  schema: "operating-cut.v1";
  status: "KNOWN" | "UNKNOWN" | "PARTIAL" | "DISPUTED";
  effective: FinancialSemantics;
  knowledgeAt: string;
  expiresAt: number;
  bindingDigest: string;
  scopeDigest: string;
  binding: {
    tenantId: string; principalId: string; workId: string; inputId: string | null; workVersion: string | null;
    entityId: string; purpose: "diligence"; rightsRevision: number;
  };
  custodian: string;
  register: string;
  /** For multi-source reads use each source's own revision. */
  sourceRevision: string | null;
  cutDigest: string;
  authorizationDigest: string;
  facts: OperatingFact[];
  coverage: { complete: boolean; missing: OperatingMetric[]; range: OperatingRange | null };
  disputes: OperatingMetric[];
  blocked: string[];
  nextCheck: { owner: OperatingOwner; by: number } | null;
  amount: OperatingAmount | null;
  executable: false;
  mode: "current" | "historical";
  sources: OperatingSource[];
  results: OperatingResult[];
  reconciliation: OperatingReconciliation[];
  references: OperatingReference[];
  observations: OperatingObservation[];
  /** The register's observation boundary is distinct from this request's release deadline. */
  registeredThrough: string;
}
