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
      status: "cited_terms"; ownerCanonical: false; executionAuthorityGranted: false; checkedAt: string; governingLaw: string;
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

// Interpret only the filing language supported by this public-source profile.
// A real sentence elsewhere in the exhibit cannot substantiate an unrelated
// price, deadline or issuer supplied in a structured field.
function citedTermsAgree(terms: PublicExclusivityTerms, scope: PublicIssuerScope,
  sources: PublicSource[], texts: Map<string, string>) {
  const day = (value: string) => {
    const date = new Date(value + "T00:00:00Z");
    return /^\d{4}-\d\d-\d\d$/.test(value) && Number.isFinite(date.getTime()) && date.toISOString().startsWith(value)
      ? date.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" }) : null;
  };
  const cites = (field: { citations: PublicCitation[] }, phrase: string) =>
    field.citations.some(citation => citation.quote.includes(phrase));
  const { issuer, security, counterparty, carveOut, transactionScope } = scope;
  const { indication, definitiveAgreement, extensionRefused, governingLaw } = terms;
  if (terms.inputClass !== "public_source_cited" || scope.inputClass !== "public_source_cited" ||
      !/^\d{10}$/.test(issuer.cik) || !issuer.name.trim() || !counterparty.name.trim() ||
      !cites(issuer, issuer.name + ", a " + issuer.jurisdiction + " corporation") ||
      !cites(counterparty, counterparty.name + ", a ") ||
      !cites(security, security.title + " (Title of Class of Securities) " + security.cusip) ||
      !cites(governingLaw, "laws of the State of " + governingLaw.value) ||
      transactionScope.kind !== "acquisition_of_all_outstanding_common_stock" ||
      !cites(transactionScope, "acquisition of all the Company’s outstanding shares of common stock") ||
      carveOut.kind !== "sale_only_of_crimetracer_business" || !cites(carveOut, "excluding any sale only of the Company’s CrimeTracer business")) return false;
  for (const source of sources) {
    const prefix = "https://www.sec.gov/Archives/edgar/data/" + Number(issuer.cik) + "/" + source.accession.replaceAll("-", "") + "/";
    if (!source.url.startsWith(prefix) || !/^[\w.-]+\.htm$/.test(source.url.slice(prefix.length)) ||
        !source.filer.includes("CIK " + issuer.cik)) return false;
  }
  const cents = indication.pricePerShareMinor;
  // Match a single dated proposal. This filing also quotes other bidders
  // and earlier indications from the same buyer at different prices.
  const proposal = "On " + day(indication.date) + ", " + counterparty.name.split(" ")[0] + " sent to ";
  const price = " a non-binding indication of interest to acquire the Company for $" +
    cents.slice(0, -2) + "." + cents.slice(-2) + " per share in cash";
  if (!/^\d{3,20}$/.test(cents) || indication.binding !== false || indication.currency !== "USD" ||
      !indication.citations.some(({ quote }) => quote.startsWith(proposal) && quote.endsWith(price) &&
        !/[.;]/.test(quote.slice(proposal.length, -price.length))) ||
      !cites(definitiveAgreement, "Agreement and Plan of Merger, dated as of " + day(definitiveAgreement.date) + ",") ||
      !cites(extensionRefused, "through " + day(extensionRefused.requestedThrough) + ". The exclusivity was not extended")) return false;

  const exhibits = sources.filter(source => texts.get(source.id)?.includes("EXCLUSIVITY AGREEMENT") &&
    texts.get(source.id)?.includes("is effective as of "));
  const represented = new Set(terms.agreements.map(a => a.source));
  if (!exhibits.length || represented.size !== terms.agreements.length || represented.size !== exhibits.length ||
      exhibits.some(source => !represented.has(source.id))) return false;
  for (const agreement of terms.agreements) {
    const text = texts.get(agreement.source)!;
    const ends = agreement.endsAtEarliestOf;
    const deadline = ends.find(end => end.kind === "fixed_time");
    const adverse = ends.find(end => end.kind === "adverse_price_proposal");
    const amended = text.includes("EXCLUSIVITY EXTENSION");
    const deadlineCited = (at: string) => /^\d{4}-\d\d-\d\dT23:59:00-07:00$/.test(at) &&
      cites(agreement, "11:59 p.m., Pacific time, on " + day(at.slice(0, 10)));
    if (agreement.id !== "exclusivity-" + agreement.effective ||
        !text.includes("is effective as of " + day(agreement.effective) + " by and between " + issuer.name) ||
        !text.includes(counterparty.name) || agreement.citations.some(item => item.source !== agreement.source) ||
        !deadline || !deadlineCited(deadline.at) || !ends.some(end => end.kind === "definitive_agreement_executed") ||
        !cites(agreement, "execution of a definitive agreement providing for the Proposed Transaction") ||
        ends.length !== (adverse ? 3 : 2) || Boolean(adverse) !== text.includes("Adverse Price Proposal")) return false;
    if (amended ? !deadline.original || !deadline.amendedOn || !deadlineCited(deadline.original) ||
        !text.includes("EXCLUSIVITY EXTENSION " + day(deadline.amendedOn) + " ") ||
        !text.includes("amended and restated as follows: “(y) 11:59 p.m., Pacific time, on " + day(deadline.at.slice(0, 10)))
        : deadline.original !== undefined || deadline.amendedOn !== undefined) return false;
    if (adverse && (!adverse.requiresWrittenTerminationNotice || adverse.referencePricePerShareMinor !== cents ||
        !cites(agreement, "proposal letter of Transom dated " + day(indication.date)) ||
        !text.includes("shall not terminate until the time at which the Company delivers to Transom a written notice"))) return false;
  }
  return true;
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
    if (texts.has(source.id)) { failures.push("duplicate_source:" + source.id); continue; }
    let bytes: Buffer;
    try { bytes = read(source); }
    catch { failures.push("source_unavailable:" + source.id); continue; }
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
  if (!failures.length && !citedTermsAgree(terms, issuerScope, sources, texts)) failures.push("terms_not_supported_by_citations");
  if (failures.length) return { status: "evidence_hold", kind: "public_citation_unverified", failures };

  const definitive = pacificStart(terms.definitiveAgreement.date);
  const windows = terms.agreements.map(agreement => {
    const fixed = Math.min(...agreement.endsAtEarliestOf.flatMap(end => end.kind === "fixed_time" ? [Date.parse(end.at)] : []));
    return { agreement, start: pacificStart(agreement.effective), end: fixed };
  });
  const active = windows.find(window => checked >= window.start && checked <= window.end && checked < definitive);
  const lastCitedEnd = Math.max(...windows.map(window => window.end));
  return {
    status: "cited_terms", ownerCanonical: false, executionAuthorityGranted: false, checkedAt, governingLaw: terms.governingLaw.value,
    issuer: { name: issuerScope.issuer.name, cik: issuerScope.issuer.cik },
    counterparty: issuerScope.counterparty.name, carveOut: issuerScope.carveOut.kind,
    inForce: Boolean(active), agreementId: active?.agreement.id ?? null,
    endsNoLaterThan: active ? new Date(active.end).toISOString() : null,
    earlierEndPossibleOn: active ? active.agreement.endsAtEarliestOf.map(end => end.kind).filter(kind => kind !== "fixed_time") : [],
    lastCitedEnd: new Date(lastCitedEnd).toISOString(),
    sources: sources.map(source => ({ id: source.id, accession: source.accession, exhibit: source.exhibit ?? null, sha256: source.sha256 })),
  };
}
