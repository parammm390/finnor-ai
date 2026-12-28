import { createBlankArtifactBytes } from "@finnor/artifacts";
import { NS, OfficePackage, ensure, semanticHash, sha256, xmlEscape } from "@finnor/ooxml";
import type { RegisteredRange } from "./evidence-execution/documents-parser";
import type { EvidenceWitness, FinancialSemantics } from "@finnor/shared-types";
import { operatingQuestion, readOperatingCut } from "./operating-cut";
import { PeDomainError } from "./types";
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
  const profile = operatingQuestion(metric);
  if (profile) {
    // The existing Work route owns current session, input and document access.
    // Never mix current table rows into a historical response, even as exclusions.
    if (!owners || !cut) throw new PeDomainError("PE_ENTITY_NOT_FOUND", "Work not found");
    const operatingCut = await readOperatingCut({ owners, sources, rows, validUntil: cut.validUntil, now, ranges: cut.ranges,
      intact: !gaps.length && cut.ranges.length === sources.length },
      scope, metric === profile ? undefined : metric.slice(profile.length + 1));
    const result = { schema: "financial-evidence.v1", scope, operatingCut, facts: [], excluded: [],
      status: operatingCut.status === "KNOWN" ? "derived" : operatingCut.status === "DISPUTED" ? "disputed" : "missing",
      singleOccurrence: "unproven", executable: false as const, expires: operatingCut.expiresAt,
      authenticated: true, authentication: { issuer: operatingCut.custodian, expires: operatingCut.expiresAt,
        scope: semanticHash(scope) },
      boundary: { sources: [], range: "registered Financials!A:M and registered PDF rows" as const,
        gaps: operatingCut.blocked, ranges: [], revision: null, owner: null, through: null, complete: false } };
    return { ...result, dependencyDigest: semanticHash(result) };
  }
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
  const authenticated = !!auth && !!auth.issuer && auth.issuer.trim() === auth.issuer && auth.scope === scopeHash &&
    Number.isSafeInteger(auth.expires) && auth.expires > time && sources.length > 0 && sameDocuments(auth.documents, sources);
  // The register cannot certify an absence as of a time before the newest
  // document it purports to cover. PostgreSQL returns UTC microseconds.
  const complete = authenticated && !gaps.length && !mismatches.length &&
    !cut?.ranges.some(range => range.missing.length) && !!register &&
    register.complete === true && !!register.owner &&
    register.owner.trim() === register.owner && register.owner.toLowerCase() !== auth.issuer.toLowerCase() &&
    register.owner.toLowerCase() !== scope.principalId.toLowerCase() && !!register.revision.trim() &&
    register.revision.trim() === register.revision && register.scope === scopeHash &&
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

type RowPin = { source: string; row: number };
type ServiceRow = RowPin & {
  account: string; contract: string; site: string; invoice: string;
  from: string; through: string; net: string; routeCost: string | null;
};
type SalesPeriod = {
  from: string; through: string; ledger: RowPin & { net: string };
};

// Normalized by the source owner, never a request body. One billed service
// record per site and period. Net includes credits; amounts are minor units.
export type RetentionCut = {
  tenantId: string; workId: string; inputId: string; principalId: string; recipientId: string;
  rightsRevision: number; expires: number; entityId: string; currency: string;
  sources: Array<{ key: string; documentId: string; versionId: string; sha256: string;
    sheet: string; columns: string; knownAt: string }>;
  opening: SalesPeriod & { rows: ServiceRow[] };
  current: SalesPeriod & { rows: Array<ServiceRow & { origin: "existing" | "new" | "acquired" | "unknown" }> };
  renewals: Array<RowPin & { account: string; contract: string; renewed: boolean }>;
  mappings: Array<RowPin & { before: string; after: string; effective: string }>;
  terms?: RowPin & { enterprise: string; debt: string; cash: string; fees: string; contingent: string };
};

function indexRows<T>(rows: T[], key: (row: T) => string) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const id = key(row);
    const group = groups.get(id) ?? [];
    group.push(row);
    groups.set(id, group);
  }
  return groups;
}

// Compare whole calendar years (including leap days) or the same seasonal
// window. Equal day counts alone do not make two different seasons comparable.
function comparableWindows(a: SalesPeriod, b: SalesPeriod) {
  const endExclusive = (d: string) => new Date(Date.parse(d) + 86_400_000).toISOString().slice(0, 10);
  const year = (d: string) => Number(d.slice(0, 4));
  const endA = endExclusive(a.through), endB = endExclusive(b.through);
  return a.from.slice(5) === b.from.slice(5) && endA.slice(5) === endB.slice(5)
    && year(endA) - year(a.from) === year(endB) - year(b.from);
}

function serviceCoverage<T extends ServiceRow>(lines: T[], period: SalesPeriod, knownAt: (line: T) => number) {
  const sorted = [...lines].sort((a,b) => a.from.localeCompare(b.from));
  const first = sorted[0]!;
  const complete = first.from === period.from && sorted[sorted.length - 1]!.through === period.through
    && sorted.every((r,i) => r.contract === first.contract && r.account === first.account
      && Date.parse(r.through) <= knownAt(r)
      && (i === 0 || Date.parse(r.from) === Date.parse(sorted[i-1]!.through) + 86_400_000));
  return { account:first.account, contract:first.contract, site:first.site, complete, lines: sorted, net: sorted.reduce((sum,r) => sum + BigInt(r.net), 0n),
    routeCost: sorted.some(r => r.routeCost === null) ? null : sorted.reduce((sum,r) => sum + BigInt(r.routeCost!), 0n) };
}

type Cell = string | bigint | number | { formula: string };

function retentionWorkbook(rows: Cell[][], header: number, last: number, sources: number, schedule?: number) {
  const pkg = new OfficePackage(createBlankArtifactBytes("xlsx"));
  const sheet = "xl/worksheets/sheet1.xml";
  const styles = "xl/styles.xml";
  const body = rows.map((fields, index) => {
    const r = index + 1;
    const cells = fields.map((field, i) => {
      const address = String.fromCharCode(65 + i) + r;
      const heading = r === header || r === 1 || r === last + 2;
      const style = heading ? 1 : typeof field === "string" ? 0 : 2;
      const tag = '<c r="' + address + '" s="' + style + '"';
      if (typeof field === "string") return tag + ' t="inlineStr"><is><t xml:space="preserve">' + xmlEscape(field) + '</t></is></c>';
      if (typeof field === "object") return tag + '><f>' + xmlEscape(field.formula) + '</f></c>';
      return tag + '><v>' + String(field) + '</v></c>';
    });
    const height = r >= 9 && r <= 12 ? 46 : r > last ? 62 : 32;
    return '<row r="' + r + '" ht="' + height + '" customHeight="1">' + cells.join("") + '</row>';
  }).join("");
  const merges = [9,10,11,12].map(r => '<mergeCell ref="B' + r + ':F' + r + '"/>').join("");
  const xml = '<worksheet xmlns="' + NS.sheet + '"><dimension ref="A1:R' + rows.length + '"/>' +
    '<sheetViews><sheetView workbookViewId="0"><pane xSplit="1" ySplit="1" topLeftCell="B2" state="frozen"/></sheetView></sheetViews>' +
    '<cols><col min="1" max="1" width="30" customWidth="1"/><col min="2" max="14" width="24" customWidth="1"/>' +
    '<col min="15" max="18" width="34" customWidth="1"/></cols>' +
    '<sheetData>' + body + '</sheetData><autoFilter ref="A' + header + ':R' + last + '"/>' +
    '<mergeCells count="4">' + merges + '</mergeCells><hyperlinks>' +
    '<hyperlink ref="A13" location="Retention!A' + sources + '" tooltip="Source versions and hashes"/>' +
    '<hyperlink ref="A8" location="Retention!A' + (schedule ?? last+2) + '" tooltip="Review valuation inputs"/>' +
    '<hyperlink ref="A' + sources + '" location="Retention!A1" tooltip="Return to the decision"/></hyperlinks></worksheet>';
  const style = pkg.text(styles)
    .replace('<fonts count="1"><font/></fonts>', '<fonts count="2"><font/><font><b/><color rgb="FF125275"/></font></fonts>')
    .replace(/<cellXfs count="1">.*?<\/cellXfs>/, '<cellXfs count="3">' +
      [0,1,2].map(i => '<xf numFmtId="' + (i === 2 ? 3 : 0) + '" fontId="' + (i === 1 ? 1 : 0) +
        '" fillId="0" borderId="0" xfId="0" applyAlignment="1" applyFont="1" applyNumberFormat="1">' +
        '<alignment vertical="center" wrapText="1"/></xf>').join("") + '</cellXfs>');
  return pkg.patch(new Map([
    [sheet, Buffer.from(xml)], [styles, Buffer.from(style)],
    [pkg.mainPart, Buffer.from(pkg.text(pkg.mainPart).replace('name="Sheet1"', 'name="Retention"'))],
  ]), [sheet, styles, pkg.mainPart]);
}

/** A private analysis, not an independent witness or permission to publish.
 * An ID crosswalk alone may change site counts but never moves economics. */
export function prepareRetentionWorkpaper(cut: RetentionCut) {
  const { opening, current, mappings, renewals, sources, expires } = cut;
  const id = (s: string) => typeof s === "string" && s.length > 0 && s.length <= 100 &&
    s.trim() === s && !/[\x00-\x1f]|_x[0-9a-f]{4}_/i.test(s);
  const day = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) &&
    new Date(s).toISOString().slice(0, 10) === s;
  ensure(Number.isSafeInteger(expires) && expires > Date.now() && expires <= 8.64e15, "RETENTION_EXPIRED");
  ensure([cut.tenantId, cut.workId, cut.inputId, cut.principalId, cut.recipientId, cut.entityId].every(id) &&
    Number.isSafeInteger(cut.rightsRevision) && cut.rightsRevision >= 0 && /^[A-Z]{3}$/.test(cut.currency) &&
    [opening.from, opening.through, current.from, current.through].every(day) &&
    opening.from <= opening.through && opening.through < current.from && current.from <= current.through,
    "RETENTION_SCOPE");
  ensure(opening.rows.length > 0 && opening.rows.length <= 1000 && current.rows.length <= 1250 &&
    mappings.length <= 1000 && renewals.length <= 1000 && sources.length <= 32, "RETENTION_BOUND");
  const keys = new Map<string, { location: string; knownAt: number }>();
  const versions = new Map<string, string>();
  for (const source of sources) {
    const pin = semanticHash([source.versionId, source.sha256]);
    ensure(/^[\w-]{1,32}$/.test(source.key) && !keys.has(source.key) &&
      [source.documentId, source.versionId, source.sheet].every(id) && /^[a-f0-9]{64}$/.test(source.sha256) &&
      (!versions.has(source.documentId) || versions.get(source.documentId) === pin) &&
      /^[A-Z]{1,3}:[A-Z]{1,3}$/.test(source.columns) && id(source.knownAt) &&
      Date.parse(source.knownAt) <= Date.now(), "RETENTION_SOURCE");
    versions.set(source.documentId, pin);
    keys.set(source.key, { location: semanticHash([source.documentId, source.sheet.toLowerCase(), source.columns]),
      knownAt: Date.parse(source.knownAt) });
  }
  const ref = ({ source, row }: RowPin) => {
    ensure(keys.has(source) && Number.isInteger(row) && row >= 1 && row <= 1_048_576, "RETENTION_LOCATION");
    return source + ":" + row;
  };
  const amount = (s: string) => {
    ensure(typeof s === "string" && /^-?(0|[1-9]\d{0,10})$/.test(s), "RETENTION_AMOUNT");
    return BigInt(s);
  };
  const locations = new Set<string>();
  for (const pin of [...opening.rows, ...current.rows, ...renewals, ...mappings, opening.ledger, current.ledger, ...(cut.terms ? [cut.terms] : [])]) {
    ref(pin);
    const location = keys.get(pin.source)!.location + ":" + pin.row;
    ensure(!locations.has(location), "RETENTION_DUPLICATE_LOCATION");
    locations.add(location);
  }
  ensure(current.rows.every(r => ["existing", "new", "acquired", "unknown"].includes(r.origin)), "RETENTION_ORIGIN");
  function ledger(period: SalesPeriod & { rows: ServiceRow[] }) {
    const invoices = new Set<string>();
    let sum = 0n;
    for (const row of period.rows) {
      ensure([row.site, row.account, row.contract, row.invoice].every(id) && !invoices.has(row.invoice) &&
        day(row.from) && day(row.through) && row.from <= row.through &&
        row.from >= period.from && row.through <= period.through, "RETENTION_INVOICE");
      invoices.add(row.invoice);
      sum += amount(row.net);
      if (row.routeCost !== null) ensure(amount(row.routeCost) >= 0n, "RETENTION_COST");
    }
    ensure(typeof period.ledger.net === "string" && /^-?(0|[1-9]\d{0,13})$/.test(period.ledger.net), "RETENTION_LEDGER");
    return { net: String(sum), variance: String(sum - BigInt(period.ledger.net)) };
  }
  const billing = { opening: ledger(opening), current: ledger(current) };
  const byOpening = indexRows(opening.rows, r => r.site);
  const comparablePeriods = comparableWindows(opening, current);
  const knownAt = (line: ServiceRow) => keys.get(line.source)!.knownAt;
  const invoice = (r: { lines: ServiceRow[] }) => r.lines.length === 1 ? r.lines[0]!.invoice : r.lines.length + " invoices";
  const reference = (r: { lines: ServiceRow[] }) => r.lines.length === 1 ? ref(r.lines[0]!) : "See invoice detail";
  const byCurrent = indexRows(current.rows, r => r.site);
  const byAccount = indexRows(opening.rows, r => r.account);
  const byRenewal = indexRows(renewals, r => r.account);
  for (const r of renewals) {
    ensure(id(r.account) && id(r.contract) && typeof r.renewed === "boolean", "RETENTION_RENEWAL");
  }
  const renewed = new Map<string, RowPin>();
  for (const [account, sites] of byAccount) {
    const claims = byRenewal.get(account);
    const claim = claims?.[0];
    if (claims?.length === 1 && claim?.renewed && sites.every(row => row.contract === claim.contract)) renewed.set(account, claim);
  }
  const byOld = indexRows(mappings, m => m.before), byNew = indexRows(mappings, m => m.after);
  for (const mapping of mappings) {
    ensure(id(mapping.before) && id(mapping.after) && day(mapping.effective), "RETENTION_MAPPING");
  }
  const used = new Set<string>();
  let direct = 0, remapped = 0, comparable = 0n, contribution = 0n, costGaps = 0;
  let baseNet = 0n, baseContribution = 0n, baseGaps = 0;
  const bridge = Array.from(byOpening.values(), lines => {
    const old = serviceCoverage(lines, opening, knownAt);
    const links = byOld.get(old.site);
    const link = links?.[0];
    const candidate = link?.after ?? old.site;
    const candidates = byCurrent.get(candidate);
    const now = candidates && serviceCoverage(candidates, current, knownAt);
    const unique = link ? links?.length === 1 && byNew.get(candidate)?.length === 1 &&
      !byCurrent.has(old.site) && !byOpening.has(candidate) && !byNew.has(old.site) &&
      link.effective >= current.from && link.effective <= current.through &&
      Date.parse(link.effective) <= keys.get(link.source)!.knownAt : !byNew.has(old.site);
    const valid = unique && old.complete && now?.complete &&
      now.lines.every(r => r.origin === "existing" || (link && r.origin === "unknown"));
    const status = !valid ? (!link && !now ? "Untraced" : "Disputed")
      : link ? "ID only" : now.account === old.account && now.contract === old.contract ? "Direct" : "Disputed";
    const economic = status === "Direct" && comparablePeriods;
    if (status === "Direct") direct++;
    if (status === "ID only") remapped++;
    if (economic || status === "ID only") used.add(candidate);
    if (economic) {
      baseNet += old.net;
      if (old.routeCost === null) baseGaps++;
      else baseContribution += old.net - old.routeCost;
      comparable += now!.net;
      if (now!.routeCost === null) costGaps++;
      else contribution += now!.net - now!.routeCost;
    }
    const renewal = renewed.get(old.account);
    const reason = !unique ? "Crosswalk conflict or date" : !now ? "No service row; check coverage"
      : !now.complete || !old.complete ? "Coverage gap, overlap, different account or contract, or evidence cutoff"
      : !valid ? "Unverified origin: " + [...new Set(now.lines.map(r => r.origin))].join(", ")
      : link ? "Reconcile account and contract" : !comparablePeriods ? "Incomparable service periods"
      : !economic ? "Account or contract changed" : now.routeCost === null || old.routeCost === null ? "Missing route cost" : "";
    const fields: Cell[] = [status, old.account, old.contract, old.site, invoice(old), old.net, reference(old),
      candidate, now ? invoice(now) : "", now ? reference(now) : "",
      links?.length === 1 ? ref(link!) : "",
      economic ? now!.net : "", economic && now!.routeCost !== null ? now!.routeCost : "",
      renewal ? ref(renewal) : "", "", reason, economic && old.routeCost !== null ? old.routeCost : "",
      status === "ID only" ? now!.net : ""];
    return { fields, priority: economic ? 2 : status === "ID only" ? 1 : 0, exposure: old.net };
  });
  bridge.sort((a, b) => a.priority - b.priority || (a.exposure > b.exposure ? -1 : a.exposure < b.exposure ? 1 : 0));
  const unresolved = byOpening.size - direct - remapped;
  const knownContribution = comparablePeriods && !costGaps && direct > 0;
  const knownBaseContribution = comparablePeriods && !baseGaps && direct > 0;
  const variance = billing.opening.variance !== "0" || billing.current.variance !== "0";
  const change = knownContribution && knownBaseContribution ? contribution - baseContribution : null;
  const question = variance ? "Which credits or missing invoice lines explain the gap to the ledger? Show both period tie-outs before we discuss retention."
    : !comparablePeriods ? "Can finance supply the same seasonal service window and invoice coverage for both periods?"
    : unresolved ? "Of the " + unresolved + " untraced or disputed sites, which changed ID versus stopped service, and what did each cohort earn after route costs?"
    : remapped ? "Can you prove the billing owner and full-period route cost for each of the " + remapped + " renamed sites?"
    : "Which renewed accounts may remove sites without a minimum spend, and how does that change contribution next quarter?";
  const reconcile = "Stop. Reconcile both periods before relying on the bridge or revising price.";
  const incomparable = "Hold price. Incomparable service periods. Obtain the same seasonal window and duration.";
  const unverified = "Hold price. Obtain matched service and route costs before underwriting contribution.";
  const decline = "Matched contribution fell. Compare a lower fixed price with seller risk-sharing on independently verified contribution. ID changes alone do not reprice.";
  const stable = "Matched contribution did not fall. Test removal rights and coverage before assuming the result persists. No price increase from an ID correction.";
  const valuation = variance ? reconcile : !comparablePeriods ? incomparable : change === null ? unverified : change < 0n ? decline : stable;
  const headline = variance ? "Reconcile the ledgers before repricing" : !comparablePeriods ? "Obtain comparable service periods before repricing"
    : change === null ? "Verify matched service and costs before repricing" : change < 0n ? "Matched contribution fell"
    : change > 0n ? "Matched contribution rose" : "Matched contribution held steady";
  const other = current.rows.filter(r => !used.has(r.site));
  const cohorts = indexRows(other, r => r.origin);
  const rows: Cell[][] = [
    ["Retention | private draft", cut.entityId, cut.currency + " minor units", "Not approval"],
    ["Service periods", opening.from, opening.through, current.from, current.through],
    ["Renewals evidenced", renewed.size, "Opening accounts", byAccount.size, "Not site retention"],
    ["Opening sites", byOpening.size, "Direct", direct, "ID only", remapped, "Unresolved", unresolved, "Traced", { formula: "D4+F4" }],
    ["Billed net | opening", BigInt(billing.opening.net), "Ledger variance", { formula:"B5-F5" }, ref(opening.ledger), BigInt(opening.ledger.net)],
    ["Billed net | current", BigInt(billing.current.net), "Ledger variance", { formula:"B6-F6" }, ref(current.ledger), BigInt(current.ledger.net)],
    ["Comparable net", comparable, "Contribution", "Unverified", "Opening same-site net", baseNet,
      "Opening contribution", knownBaseContribution ? baseContribution : "Unverified"],
    ["Valuation input", "On hold", "Contribution change", knownContribution && knownBaseContribution ?
      { formula: "D7-H7" } : "Unverified", "Full periods only; reconcile gaps before relying on this change."],
    ["Ask management", question],
    ["If unclear", "Request dispatch crosswalk, termination dates, invoices and route cost detail for the highest-exposure rows below."],
    ["Decision", valuation],
    ["Coverage", "Source assertions only. Missing is not churn. ID only excludes economics. Recheck after edits and before use."],
    ["Work | go to sources", cut.workId, "Input", cut.inputId, "Expires UTC", new Date(expires).toISOString()],
    ["Status", "Account", "Contract", "Opening site", "Opening invoice", "Opening net", "Opening ref", "Current site",
      "Current invoice", "Current ref", "Mapping ref", "Comparable net", "Route cost", "Renewal ref", "Review note",
      "Reason / next check", "Prior matched route cost", "ID-only net (excluded)"],
  ];
  const header = rows.length;
  rows.push(...bridge.map(r => r.fields));
  const last = rows.length;
  const statusRange = "A" + (header+1) + ":A" + last;
  rows[3]![3] = { formula: 'COUNTIF(' + statusRange + ',"Direct")' };
  rows[3]![5] = { formula: 'COUNTIF(' + statusRange + ',"ID only")' };
  rows[3]![7] = { formula: "B4-J4" };
  rows[4]![1] = { formula: "SUM(F" + (header+1) + ":F" + last + ")" };
  if (!comparablePeriods) {
    rows[6]![5] = "Incomparable";
  }
  else rows[6]![5] = { formula: 'SUMIF(' + statusRange + ',"Direct",F' + (header+1) + ':F' + last + ')' };
  if (knownBaseContribution) rows[6]![7] = { formula: "F7-SUM(Q" + (header+1) + ":Q" + last + ")" };
  rows[6]![1] = { formula: "SUM(L" + (header + 1) + ":L" + last + ")" };
  if (knownContribution) rows[6]![3] = { formula: "B7-SUM(M" + (header + 1) + ":M" + last + ")" };
  if (change !== null) {
    const count = (col: string) => "COUNT(" + col + (header+1) + ":" + col + last + ")";
    const missing = ["L","M","Q"].map(col => count(col) + "<>D4").join(",");
    rows[10]![1] = { formula: 'IF(OR(D5<>0,D6<>0),"' + reconcile +
      '",IF(OR(D4=0,' + missing + ',COUNT(D8)<>1),"' + unverified + '",IF(D8<0,"' + decline + '","' + stable + '")))' };
  }
  if (!comparablePeriods) rows[6]![1] = "Incomparable";
  rows.push([], ["Current bridge", "Records", "Billed net", "Treatment"],
    ["Direct", { formula:"D4" }, comparablePeriods ? { formula:"B7" } : 0, "Same account, contract and site; verify route invoices."],
    ["ID only", { formula:"F4" }, { formula:"SUM(R" + (header+1) + ":R" + last + ")" }, "Excluded; confirm customer and contract."]);
  for (const [origin, records] of cohorts) {
    rows.push([origin, records.length, records.reduce((sum, r) => sum + amount(r.net), 0n), "Excluded; inspect service dates and credits below."]);
  }
  rows.push(["Unallocated net", "", { formula: "B6-SUM(C" + (last + 3) + ":C" + rows.length + ")" }, "Expected zero; separate from ledger variance."]);
  rows.push([], ["Other current rows", "Site", "Account", "Contract", "Invoice", "Net", "Source", "From", "Through"]);
  for (const r of other) rows.push([r.origin, r.site, r.account, r.contract, r.invoice, amount(r.net), ref(r), r.from, r.through]);
  const details = [...byOpening.values(), ...byCurrent.values()].filter(group => group.length > 1);
  if (details.length) {
    rows.push([], ["Invoice detail", "Site", "Account", "Contract", "Invoice", "Net", "Source", "From", "Through", "Route cost"]);
    for (const group of details) for (const r of group) rows.push(["origin" in r ? "Current" : "Opening",
      r.site, r.account, r.contract, r.invoice, amount(r.net), ref(r), r.from, r.through, r.routeCost === null ? "" : amount(r.routeCost)]);
  }
  rows.push([], ["Renewal evidence", "Account", "Contract", "Claim", "Source"]);
  for (const r of renewals) rows.push([renewed.has(r.account) ? "Counted" : "Not counted", r.account, r.contract, r.renewed ? "Yes" : "No", ref(r)]);
  rows.push([], ["Crosswalk", "Before", "After", "Effective", "Source"]);
  for (const m of mappings) rows.push(["Verify dispatch", m.before, m.after, m.effective, ref(m)]);
  rows.push([], ["Source key", "Document", "Version", "Sheet", "Columns", "Known at", "SHA-256"]);
  const register = rows.length;
  for (const s of sources) rows.push([s.key, s.documentId, s.versionId, s.sheet, s.columns, s.knownAt, s.sha256]);
  const dependencyDigest = semanticHash(cut);
  rows.push(["Cut SHA-256", dependencyDigest]);
  const schedule = rows.length + 1;
  const terms = cut.terms;
  if (terms) {
    const [enterprise, debt, cash, fees, contingent] = [terms.enterprise, terms.debt, terms.cash, terms.fees, terms.contingent].map(amount);
    ensure(enterprise! > 0n && debt! >= 0n && cash! >= 0n && fees! >= 0n && contingent! >= 0n &&
      enterprise! + cash! >= debt! + contingent!, "RETENTION_TERMS");
    const input = schedule + 1, scenario = schedule + 3;
    rows.push(
      ["Illustration only", "Enterprise value", "Debt assumed", "Surplus cash", "Fees paid", "At-risk cap", "Assumptions source"],
      ["Proposed terms", enterprise!, debt!, cash!, fees!, contingent!, ref(terms)],
      ["Equity bridge", "Seller at close", "Sponsor at close", "Later payment", "Sponsor total", "Check: expect 0"],
    );
    for (const [index,label] of ["Full fixed", "Reduced fixed", "Deferred: max paid"].entries()) {
      const n = scenario + index;
      rows.push([label, {formula:"B"+input+"-C"+input+"+D"+input+(index ? "-F"+input : "")},
        {formula:"B"+n+"+E"+input}, index === 2 ? {formula:"F"+input} : 0, {formula:"C"+n+"+D"+n},
        {formula:"E"+n+"-E"+input+"+C"+input+"-D"+input+"-B"+input+(index === 1 ? "+F"+input : "")}]);
    }
    rows.push(["Funding basis", "Debt stays; no new financing. Sponsor pays equity and fees.",
      "Surplus cash stays in target; not a funding source.", "No discounting. No earn-out credit until independently verified."]);
  }
  rows.push(["Dispatch handoff", "Filter status for Untraced and Disputed. Start at the top.",
    "Compare site, service dates and invoice against dispatch logs.",
    "Log evidence and owner in Review note. Never infer churn from a gap.",
    "Finance checks credits and costs. Reissue from corrected sources."]);
  const bytes = retentionWorkbook(rows, header, last, register, terms ? schedule : undefined);
  ensure(Date.now() < expires, "RETENTION_EXPIRED");
  return { bytes, sha256: sha256(bytes), dependencyDigest, expires, executable: false as const,
    comparablePeriods, headline, sites: byOpening.size, accounts: byAccount.size, renewed: renewed.size, direct, remapped, unresolved, billing, question, valuation,
    comparableNet: String(comparable), contribution: knownContribution ? String(contribution) : null,
    priorContribution: knownBaseContribution ? String(baseContribution) : null, schedule: terms ? schedule : null };
}

type Paper = ReturnType<typeof prepareRetentionWorkpaper>;

function decisionPage(title: string, sections: [string,string][], source: string) {
  const pkg = new OfficePackage(createBlankArtifactBytes("docx"));
  const paragraph = (text: string, size: number, color: string, bold = false) =>
    '<w:p><w:pPr><w:spacing w:before="100" w:after="100"/></w:pPr><w:r><w:rPr>' +
    (bold ? "<w:b/>" : "") + '<w:color w:val="' + color + '"/><w:sz w:val="' + size +
    '"/></w:rPr><w:t>' + xmlEscape(text) + '</w:t></w:r></w:p>';
  const body = paragraph("DEAL TEAM   /   PRIVATE DRAFT   /   NOT FOR DISTRIBUTION", 18, "126B6D", true) +
    paragraph(title, 36, "123450", true) +
    sections.map(([heading,detail]) => paragraph(heading,23,"126B6D",true) + paragraph(detail,22,"152F45")).join("") +
    paragraph(source,17,"425C70");
  const xml = pkg.text(pkg.mainPart).replace(/<w:body>.*?<w:sectPr/, "<w:body>" + body + "<w:sectPr");
  ensure(xml.includes(xmlEscape(title)), "RETENTION_PAGE");
  return pkg.patch(new Map([[pkg.mainPart, Buffer.from(xml)]]),[pkg.mainPart]);
}

function committeeSlide(rows: string[], footer: string) {
  const pkg = new OfficePackage(createBlankArtifactBytes("pptx"));
  const part = "ppt/slides/slide1.xml";
  const box = (text: string, i: number, y: number, height: number, size: number, color: string) =>
    '<p:sp><p:nvSpPr><p:cNvPr id="' + (i+2) + '" name="Decision ' + i + '"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>' +
    '<p:spPr><a:xfrm><a:off x="500000" y="' + y + '"/><a:ext cx="11100000" cy="' + height + '"/></a:xfrm>' +
    '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>' +
    '<p:txBody><a:bodyPr wrap="square" anchor="ctr"/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="' + size +
    '" b="' + (i <= 1 ? 1 : 0) + '"><a:solidFill><a:srgbClr val="' + color + '"/></a:solidFill>' +
    '<a:latin typeface="Liberation Sans"/></a:rPr><a:t>' + xmlEscape(text) + '</a:t></a:r></a:p></p:txBody></p:sp>';
  const shapes = box("INVESTMENT COMMITTEE    /    PRIVATE    /    DECISION REQUEST",0,160000,400000,1450,"116662") +
    rows.map((row,i) => box(row,i+1,610000 + i*1280000,1240000,i ? 2050 : 2850,i===2 ? "116662" : "153654")).join("") +
    box(footer,6,5890000,810000,1280,"425C70");
  const slide = pkg.text(part).replace("</p:spTree>", shapes + "</p:spTree>");
  return pkg.patch(new Map([[part,Buffer.from(slide)]]),[part]);
}

export function retentionDelivery(cut: RetentionCut, paper: Paper, medium: string) {
  if (medium === "workbook") return { title:"Site retention review.xlsx",bytes:paper.bytes,sha256:paper.sha256 };
  const period = cut.current.from + " to " + cut.current.through;
  const unit = new Intl.NumberFormat("en-US", { style:"currency", currency:cut.currency, currencyDisplay:"code" });
  const scale = 10 ** (unit.resolvedOptions().maximumFractionDigits ?? 2);
  const money = (n: string) => unit.format(Number(n) / scale);
  const coverage = paper.renewed + "/" + paper.accounts + " accounts renewed. Of " + paper.sites +
    " opening sites, " + paper.direct + " match directly, " + paper.remapped + " by ID only and " + paper.unresolved + " remain unresolved.";
  const economics = !paper.comparablePeriods ? "The service windows differ. Raw totals cannot establish a change in contribution."
    : paper.contribution !== null && paper.priorContribution !== null
    ? "Matched contribution: " + money(paper.priorContribution) + " to " + money(paper.contribution) + ". Excludes ID-only sites."
    : "Matched contribution cannot be compared. Obtain full route costs in both periods.";
  const terms = cut.terms;
  const termsText = !paper.comparablePeriods ? "Do not reprice on these totals." : terms ? "Illustrative EV: " + money(terms.enterprise) + ". Reduced fixed EV: " +
    money(String(BigInt(terms.enterprise)-BigInt(terms.contingent))) + ". Deferred alternative puts up to " +
    money(terms.contingent) + " at risk. These are proposed terms, not an appraisal."
    : "No authorized price assumptions. Defer a bid pending proposed terms.";
  const source = "Retention | " + period + " vs " + cut.opening.from + " to " + cut.opening.through +
    " | A3:J8" + (paper.schedule ? ", A" + paper.schedule + ":G" + (paper.schedule+5) : "") +
    " | Cut " + paper.dependencyDigest;
  let bytes: Buffer;
  if (medium === "deck") {
    bytes = committeeSlide([paper.headline,coverage,economics,
      paper.valuation], source);
  } else if (medium === "memo") {
    bytes = decisionPage("Do not underwrite parent renewals as site revenue", [
      ["Recommendation", paper.valuation + " " + termsText],
      ["What challenges the thesis", coverage + " " + economics + " Total billing moved from " +
        money(paper.billing.opening.net) + " to " + money(paper.billing.current.net) + ". Test removal rights before assuming contracted volume."],
      ["Downside and alternative", "A buyer could inherit route costs without minimum spend. Observe another billing cycle or walk if the seller cannot verify service. For deferred consideration, freeze cohort and cost allocation at signing, exclude acquisitions, require independent dispute review and test liquidity at maximum payout."],
      ["IC decision", paper.headline + ". " + paper.question],
    ], source);
  } else if (medium === "meeting") {
    bytes = decisionPage("Management meeting | separate churn from migration", [
      ["Open with the contradiction",coverage + " " + paper.question],
      ["Test the contract", "Can a central buyer remove a location without cancelling? Show the signed minimum-volume clause and one removal notice."],
      ["Test margin", economics + " Which routes lost density? Reconcile one full-period matched invoice to labor, travel and credits."],
      ["If the answer is anecdotal", "Ask dispatch for the dated ID mapping and service log for the first disputed site, plus a direct match as a control. Have finance trace both to credit notes and the ledger before returning to price."],
    ],source);
  } else {
    ensure(medium === "seller","INVALID_RETENTION_REQUEST");
    bytes = decisionPage("Draft to the seller’s finance director", [
      ["Subject: Site service reconciliation | " + period,"Please help us distinguish changes in dispatch identifiers from changes in service. Gaps in the current extract do not establish cancellations."],
      ["Request","For " + period + ", please provide a dated old-to-new site register, service dates, any signed removal notices and the related invoice and credit references. Please separate acquired locations."],
      ["Next step","Please confirm the finance and dispatch contacts for a joint reconciliation before our next diligence meeting. Use the agreed data room and omit personal details."],
    ],"Internal review only. Confirm recipient, prior correspondence, channel and permission before sending. No transmission authorized.");
  }
  return {title:"Retention " + medium + (medium === "deck" ? ".pptx" : ".docx"), bytes, sha256:sha256(bytes)};
}

// The owner must independently reread and authorize the cut and destination.
// A matching digest is only a dependency check, never a delivery grant.
export function assertRetentionCurrent(draft: ReturnType<typeof prepareRetentionWorkpaper>, fresh: RetentionCut, recipientId: string) {
  ensure(Date.now() < draft.expires && fresh.expires === draft.expires && fresh.recipientId === recipientId &&
    semanticHash(fresh) === draft.dependencyDigest && sha256(draft.bytes) === draft.sha256, "RETENTION_RECHECK_REQUIRED");
}
