import { createHash } from "node:crypto";

/** Exclusivity read from cited public filings (SEC EDGAR). These are public-source
 * inputs, not the owner's canonical V1 artifacts. Every fact is used only after its
 * source bytes match the pinned SHA-256 and its quote appears verbatim in them. */
export type PublicSource = {
  id: string; file: string; form: string; exhibit?: string; accession: string;
  filedOn: string; filer: string; url: string; sha256: string; retrievedAt: string;
};
export type PublicCitation = { source: string; quote: string };
type EndCondition =
  | { kind: "definitive_agreement_executed" }
  | { kind: "fixed_time"; at: string; original?: string; amendedOn?: string }
  | { kind: "adverse_price_proposal"; referencePricePerShareMinor: string; requiresWrittenTerminationNotice: boolean };
type Agreement = { id: string; effective: string; source: string; endsAtEarliestOf: EndCondition[]; citations: PublicCitation[] };
type Cited<T> = T & { citations: PublicCitation[] };
export type PublicExclusivityTerms = {
  schema: "finnor.sourcing.exclusivity-terms.v1"; inputClass: "public_source_cited"; ownerCanonical: false;
  governingLaw: Cited<{ value: string }>;
  indication: Cited<{ date: string; binding: boolean; pricePerShareMinor: string; currency: string }>;
  agreements: Agreement[];
  extensionRefused: Cited<{ requestedThrough: string }>;
  definitiveAgreement: Cited<{ date: string }>;
};
export type PublicIssuerScope = {
  schema: "finnor.sourcing.issuer-scope.v1"; inputClass: "public_source_cited"; ownerCanonical: false;
  issuer: Cited<{ name: string; cik: string; jurisdiction: string }>;
  security: Cited<{ title: string; cusip: string }>;
  counterparty: Cited<{ name: string }>;
  transactionScope: Cited<{ kind: string }>;
  carveOut: Cited<{ kind: string }>;
};

export type PublicExclusivity =
  | { status: "evidence_hold"; kind: "public_citation_unverified"; failures: string[] }
  | {
      status: "cited_terms"; ownerCanonical: false; checkedAt: string; governingLaw: string;
      issuer: { name: string; cik: string }; counterparty: string; carveOut: string;
      inForce: boolean; agreementId: string | null; endsNoLaterThan: string | null;
      earlierEndPossibleOn: EndCondition["kind"][]; lastCitedEnd: string;
      sources: { id: string; accession: string; exhibit: string | null; sha256: string }[];
    };

const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: "\u00a0" };

/** Same normalization the manifests were cut with: drop tags, decode entities, collapse whitespace. */
export function normalizedFilingText(bytes: Buffer): string {
  return bytes.toString("utf8").replace(/<[^>]+>/g, " ")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, ref: string) => {
      if (ref[0] !== "#") return entities[ref.toLowerCase()] ?? match;
      const code = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : Number(ref.slice(1));
      return Number.isInteger(code) && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    })
    .replace(/\s+/g, " ");
}

function citationsOf(value: unknown, out: PublicCitation[] = []): PublicCitation[] {
  if (Array.isArray(value)) value.forEach(item => citationsOf(item, out));
  else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (key === "citations" && Array.isArray(item)) out.push(...item as PublicCitation[]);
      else citationsOf(item, out);
    }
  }
  return out;
}

function pacificStart(date: string): number {
  // Every cited agreement date falls in Pacific Daylight Time (UTC-7).
  return Date.parse(`${date}T00:00:00-07:00`);
}

export function evaluatePublicExclusivity(input: {
  sources: PublicSource[]; terms: PublicExclusivityTerms; issuerScope: PublicIssuerScope;
  read: (source: PublicSource) => Buffer; checkedAt: string;
}): PublicExclusivity {
  const { sources, terms, issuerScope, read, checkedAt } = input;
  const failures: string[] = [];
  const texts = new Map<string, string>();
  for (const source of sources) {
    const bytes = read(source);
    if (createHash("sha256").update(bytes).digest("hex") !== source.sha256) failures.push(`source_bytes_mismatch:${source.id}`);
    else texts.set(source.id, normalizedFilingText(bytes));
  }
  if (terms.ownerCanonical !== false || issuerScope.ownerCanonical !== false) failures.push("public_inputs_must_not_claim_owner_canonical");
  const citations = [...citationsOf(terms), ...citationsOf(issuerScope)];
  if (!citations.length) failures.push("no_citations");
  for (const [index, citation] of citations.entries()) {
    const text = texts.get(citation.source);
    if (!text) failures.push(`citation_source_unverified:${index}:${citation.source}`);
    else if (!citation.quote || !text.includes(citation.quote)) failures.push(`quote_not_in_source:${index}:${citation.source}`);
  }
  for (const agreement of terms.agreements) {
    if (!texts.has(agreement.source) || !agreement.citations.length) failures.push(`agreement_uncited:${agreement.id}`);
    if (!agreement.endsAtEarliestOf.some(end => end.kind === "fixed_time")) failures.push(`agreement_without_outside_date:${agreement.id}`);
  }
  const checked = Date.parse(checkedAt);
  if (!Number.isFinite(checked)) throw new Error("PUBLIC_EXCLUSIVITY_INVALID_CHECK_TIME");
  if (failures.length) return { status: "evidence_hold", kind: "public_citation_unverified", failures };

  const definitive = pacificStart(terms.definitiveAgreement.date);
  const windows = terms.agreements.map(agreement => {
    const fixed = Math.min(...agreement.endsAtEarliestOf.flatMap(end => end.kind === "fixed_time" ? [Date.parse(end.at)] : []));
    return { agreement, start: pacificStart(agreement.effective), end: fixed };
  });
  const active = windows.find(window => checked >= window.start && checked <= window.end && checked < definitive);
  const lastCitedEnd = Math.max(...windows.map(window => window.end));
  return {
    status: "cited_terms", ownerCanonical: false, checkedAt, governingLaw: terms.governingLaw.value,
    issuer: { name: issuerScope.issuer.name, cik: issuerScope.issuer.cik },
    counterparty: issuerScope.counterparty.name, carveOut: issuerScope.carveOut.kind,
    inForce: Boolean(active), agreementId: active?.agreement.id ?? null,
    endsNoLaterThan: active ? new Date(active.end).toISOString() : null,
    earlierEndPossibleOn: active ? active.agreement.endsAtEarliestOf.map(end => end.kind).filter(kind => kind !== "fixed_time") : [],
    lastCitedEnd: new Date(lastCitedEnd).toISOString(),
    sources: sources.map(source => ({ id: source.id, accession: source.accession, exhibit: source.exhibit ?? null, sha256: source.sha256 })),
  };
}
