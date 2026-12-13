import { semanticHash } from "@finnor/ooxml";
import type { RegisteredRange } from "./evidence-execution/documents-parser";
import type { EvidenceWitness, FinancialSemantics } from "@finnor/shared-types";
import { exactBinary, exactCompare, exactScale } from "./evidence-execution/exact";

export interface ReportedAmount {
  metric: string;
  value: string;
  witness: EvidenceWitness;
  knownAt: string;
  supersedes: string | null;
}

export type FinancialQuestion = {
  metric: string;
  basis: FinancialSemantics;
  deadline: number;
};
type Source = { documentId: string; versionId: string | null; sha256: string | null };
type Population = {
  tenantId: string; workId: string; principalId: string; rightsRevision: number;
  root: { entityId: string; entityType: string }; question: FinancialQuestion;
  use: "diligence";
};

// Server-owned lookups, never request payloads. The population owner reads its
// own register. It is deliberately not given the producer's list or row count.
export type CoverageReaders = {
  authenticate: (scope: Population) => Promise<{
    issuer: string; scope: string; expires: number; documents: Source[];
  } | null>;
  enumerate: (scope: Population) => Promise<{
    owner: string; scope: string; revision: string; asOf: number; expires: number;
    documents: Source[]; occurrences: string[]; complete: boolean;
  } | null>;
};

function sameSet(a: string[], b: string[]) {
  return a.length === b.length && new Set(a).size === a.length && new Set(b).size === b.length &&
    semanticHash([...a].sort()) === semanticHash([...b].sort());
}
function sameDocuments(a: Source[], b: Source[]) {
  return a.every(d => d.versionId && d.sha256) && sameSet(a.map(semanticHash), b.map(semanticHash));
}

// A missing claim depends on the searched population, including all documents
// with no matching row. Re-read the cut for every use. Never grant execution.
export async function resolveFinancialQuestion(scope: Population, sources: Source[], rows: ReportedAmount[],
  gaps: string[], owners: CoverageReaders | undefined, now: () => number = Date.now,
  cut?: { ranges: Array<RegisteredRange & { documentId: string; versionId: string }>; validUntil: number }) {
  const { metric, basis, deadline } = scope.question;
  const scopeHash = semanticHash(scope);
  const named = rows.filter(r => r.metric === metric);
  const matches = named.filter(r => semanticHash(r.witness.semantics) === semanticHash(basis));
  const mismatches = named.filter(r => !matches.includes(r));
  const trace = ({ value, witness, knownAt, supersedes }: ReportedAmount) => {
    if (!witness.semantics || typeof witness.rawValue !== "string" ||
      exactCompare(exactScale(witness.rawValue, witness.semantics.scale, witness.semantics.sign), value) ||
      !sources.some(s => s.documentId === witness.recordId && s.versionId === witness.version && s.sha256 === witness.contentDigest)) {
      throw new Error("UNRESOLVED_FINANCIAL_WITNESS");
    }
    return { value, knownAt, supersedes, basis: witness.semantics,
      effective: { periodStart: witness.semantics.periodStart, periodEnd: witness.semantics.periodEnd },
      location: witness.anchor, documentId: witness.recordId,
      versionId: witness.version, sha256: witness.contentDigest, raw: witness.rawValue,
      interpretation: witness.modulePath, occurrence: witness.id };
  };
  const facts = matches.map(trace);
  const excluded = mismatches.map(trace);
  const [auth, register] = owners ? await Promise.all([
    owners.authenticate(structuredClone(scope)), owners.enumerate(structuredClone(scope)),
  ]) : [null, null];
  const time = now();
  const validUntil = cut?.validUntil ?? deadline;
  if (!Number.isSafeInteger(validUntil) || time >= validUntil ||
      !Number.isSafeInteger(deadline) || time >= deadline) throw new Error("EVIDENCE_DEADLINE");
  const authenticated = !!auth && !!auth.issuer && auth.scope === scopeHash &&
    Number.isSafeInteger(auth.expires) && auth.expires > time && sources.length > 0 && sameDocuments(auth.documents, sources);
  // The register cannot certify an absence as of a time before the newest
  // document it purports to cover. PostgreSQL returns UTC microseconds.
  const complete = authenticated && !gaps.length && !mismatches.length &&
    !cut?.ranges.some(range => range.missing.length) && !!register &&
    register.complete === true && !!register.owner && register.owner !== auth.issuer &&
    register.owner.trim() === register.owner && register.owner.toLowerCase() !== auth.issuer.trim().toLowerCase() &&
    register.owner.toLowerCase() !== scope.principalId.toLowerCase() && !!register.revision.trim() && register.scope === scopeHash &&
    Number.isSafeInteger(register.asOf) && register.asOf > 0 && register.asOf <= time &&
    rows.every(row => Number.isFinite(Date.parse(row.knownAt)) &&
      row.knownAt <= new Date(register.asOf).toISOString().replace("Z","000Z")) &&
    Number.isSafeInteger(register.expires) && register.expires > time &&
    sameDocuments(register.documents, sources) && sameSet(register.occurrences, facts.map(f => f.occurrence));
  const conflict = new Set(facts.map(f => f.value)).size > 1;
  const boundary = { sources, range: "registered Financials!A:M and registered PDF rows" as const, gaps,
    ranges: cut?.ranges ?? [], revision: complete ? register.revision : null, owner: complete ? register.owner : null,
    through: complete ? register.asOf : null, complete };
  const result = { schema: "financial-evidence.v1", scope, facts, boundary, authenticated,
    excluded, authentication: authenticated ? { issuer: auth.issuer, expires: auth.expires, scope: auth.scope } : null,
    status: conflict ? "disputed" : facts.length ? "reported" : complete ? "absent_in_register" : "missing",
    singleOccurrence: facts.length > 1 ? "refuted" : complete && facts.length === 1 ? "supported" : "unproven",
    expires: Math.min(deadline, validUntil, authenticated ? auth.expires : deadline, complete ? register.expires : deadline),
    executable: false as const };
  return { ...result, dependencyDigest: semanticHash(result) };
}

// A counterexample to uniqueness does not require selecting an IRR or
// extrapolating a solver outside its supported sign convention. Evaluate
// the supplied periodic rates as exact NPV numerators, without division.
export function checkPeriodicReturnAmbiguity(flows: readonly string[], candidates: readonly string[]) {
  if (flows.length < 2 || flows.length > 13 || candidates.length > 16 ||
    flows.every(amount => exactCompare(amount, "0") === 0)) throw new Error("INVALID_PERIODIC_SERIES");
  const roots = new Set<string>();
  for (const rate of candidates) {
    const base = exactBinary("add", "1", rate);
    if (exactCompare(base, "0") <= 0) continue;
    const numerator = flows.reduce((n, amount) => exactBinary("add",
      exactBinary("multiply", n, base), amount), "0");
    if (exactCompare(numerator, "0") === 0) roots.add(exactBinary("subtract", base, "1"));
  }
  return { roots: [...roots], uniqueness: roots.size > 1 ? "refuted" : "unproven", selected: null };
}
