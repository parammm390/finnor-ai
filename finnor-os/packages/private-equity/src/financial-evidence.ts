import { createBlankArtifactBytes } from "@finnor/artifacts";
import { NS, OfficePackage, ensure, semanticHash, sha256, xmlEscape } from "@finnor/ooxml";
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

type Cell = string | bigint | number | { formula: string };

function retentionWorkbook(rows: Cell[][], header: number, last: number) {
  const pkg = new OfficePackage(createBlankArtifactBytes("xlsx"));
  const sheet = "xl/worksheets/sheet1.xml";
  const styles = "xl/styles.xml";
  const body = rows.map((fields, index) => {
    const r = index + 1;
    const cells = fields.map((field, i) => {
      const address = String.fromCharCode(65 + i) + r;
      const tag = '<c r="' + address + '" s="' + (r === header || r === 1 || r === last + 2 ? 1 : 0) + '"';
      if (typeof field === "string") return tag + ' t="inlineStr"><is><t xml:space="preserve">' + xmlEscape(field) + '</t></is></c>';
      if (typeof field === "object") return tag + '><f>' + xmlEscape(field.formula) + '</f></c>';
      return tag + '><v>' + String(field) + '</v></c>';
    });
    return '<row r="' + r + '">' + cells.join("") + '</row>';
  }).join("");
  const xml = '<worksheet xmlns="' + NS.sheet + '"><dimension ref="A1:O' + rows.length + '"/>' +
    '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" state="frozen"/></sheetView></sheetViews>' +
    '<cols><col min="1" max="1" width="29" customWidth="1"/><col min="2" max="15" width="25" customWidth="1"/></cols>' +
    '<sheetData>' + body + '</sheetData><autoFilter ref="A' + header + ':O' + last + '"/></worksheet>';
  const style = pkg.text(styles)
    .replace('<fonts count="1"><font/></fonts>', '<fonts count="2"><font/><font><b/><color rgb="FF125275"/></font></fonts>')
    .replace('<cellXfs count="1">', '<cellXfs count="2">')
    .replace('</cellXfs>', '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>');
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
  for (const pin of [...opening.rows, ...current.rows, ...renewals, ...mappings, opening.ledger, current.ledger]) {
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
  ensure(byOpening.size === opening.rows.length, "AMBIGUOUS_OPENING_COHORT");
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
  let baseNet = 0n, baseContribution = 0n, baseGaps = 0, identityNet = 0n;
  const bridge = opening.rows.map(old => {
    const links = byOld.get(old.site);
    const link = links?.[0];
    const candidate = link?.after ?? old.site;
    const candidates = byCurrent.get(candidate);
    const now = candidates?.[0];
    const unique = link ? links?.length === 1 && byNew.get(candidate)?.length === 1 &&
      !byCurrent.has(old.site) && !byOpening.has(candidate) && !byNew.has(old.site) &&
      link.effective >= current.from && link.effective <= current.through &&
      Date.parse(link.effective) <= keys.get(link.source)!.knownAt : !byNew.has(old.site);
    const valid = unique && candidates?.length === 1 && now && now.origin !== "acquired" && now.origin !== "new" &&
      old.from === opening.from && old.through === opening.through &&
      now.from === current.from && now.through === current.through &&
      Date.parse(now.through) <= keys.get(now.source)!.knownAt && Date.parse(old.through) <= keys.get(old.source)!.knownAt;
    const status = !valid ? (!link && !now ? "Untraced" : "Disputed")
      : link ? "ID only" : now.account === old.account && now.contract === old.contract ? "Direct" : "Disputed";
    const economic = status === "Direct";
    if (status === "Direct") direct++;
    if (status === "ID only") { remapped++; identityNet += amount(now!.net); }
    if (status === "Direct" || status === "ID only") used.add(candidate);
    if (economic) {
      baseNet += amount(old.net);
      if (old.routeCost === null) baseGaps++;
      else baseContribution += amount(old.net) - amount(old.routeCost);
      comparable += amount(now!.net);
      if (now!.routeCost === null) costGaps++;
      else contribution += amount(now!.net) - amount(now!.routeCost);
    }
    const renewal = renewed.get(old.account);
    const fields: Cell[] = [status, old.account, old.contract, old.site, old.invoice, amount(old.net), ref(old),
      candidate, candidates?.length === 1 ? now!.invoice : "", candidates?.length === 1 ? ref(now!) : "",
      links?.length === 1 ? ref(link!) : "",
      economic ? amount(now!.net) : "", economic && now!.routeCost !== null ? amount(now!.routeCost) : "",
      renewal ? ref(renewal) : "", ""];
    return { fields, economic, exposure: amount(old.net) };
  });
  bridge.sort((a, b) => Number(a.economic) - Number(b.economic) || (a.exposure > b.exposure ? -1 : a.exposure < b.exposure ? 1 : 0));
  const unresolved = opening.rows.length - direct - remapped;
  const question = "Of the " + unresolved + " untraced or disputed sites, which changed ID versus stopped service, and what did each cohort earn after route costs?";
  const valuation = "Hold price. If route margins fell, compare a lower bid with seller risk-sharing on independently verified contribution. ID changes alone do not reprice.";
  const knownContribution = !costGaps && direct > 0;
  const priorContribution = !baseGaps && direct > 0 ? baseContribution : null;
  const other = current.rows.filter(r => !used.has(r.site));
  const cohorts = indexRows(other, r => r.origin);
  const rows: Cell[][] = [
    ["Retention | private draft", cut.entityId, cut.currency + " minor units", "Not approval"],
    ["Service periods", opening.from, opening.through, current.from, current.through],
    ["Renewals evidenced", renewed.size, "Opening accounts", byAccount.size, "Not site retention"],
    ["Opening sites", opening.rows.length, "Direct", direct, "ID only", remapped, "Unresolved", unresolved, "Traced", { formula: "D4+F4" }],
    ["Billed net | opening", BigInt(billing.opening.net), "Ledger variance", BigInt(billing.opening.variance), ref(opening.ledger)],
    ["Billed net | current", BigInt(billing.current.net), "Ledger variance", BigInt(billing.current.variance), ref(current.ledger)],
    ["Comparable net", comparable, "Contribution", "Unverified", "Opening same-site net", baseNet,
      "Opening contribution", priorContribution ?? "Unverified"],
    ["Valuation input", "On hold", "Contribution change", knownContribution && priorContribution !== null ?
      { formula: "D7-H7" } : "Unverified", "Full periods only; reconcile gaps before relying on this change."],
    ["Ask management", question],
    ["If unclear", "Request dispatch crosswalk, termination dates, invoices and route cost detail for the highest-exposure rows below."],
    ["Decision", valuation],
    ["Coverage", "Source assertions only. Missing is not churn. ID only excludes economics. Recheck after edits and before use."],
    ["Work", cut.workId, "Input", cut.inputId, "Expires UTC", new Date(expires).toISOString()],
    ["Status", "Account", "Contract", "Opening site", "Opening invoice", "Opening net", "Opening ref", "Current site",
      "Current invoice", "Current ref", "Mapping ref", "Comparable net", "Route cost", "Renewal ref", "Review note"],
  ];
  const header = rows.length;
  rows.push(...bridge.map(r => r.fields));
  const last = rows.length;
  rows[6]![1] = { formula: "SUM(L" + (header + 1) + ":L" + last + ")" };
  if (knownContribution) rows[6]![3] = { formula: "B7-SUM(M" + (header + 1) + ":M" + last + ")" };
  rows.push([], ["Current bridge", "Records", "Billed net", "Treatment"],
    ["Direct", direct, comparable, "Same account, contract and site; verify route invoices."],
    ["ID only", remapped, identityNet, "Not added to comparable net or contribution. Confirm customer and contract."]);
  for (const [origin, records] of cohorts) {
    rows.push([origin, records.length, records.reduce((sum, r) => sum + amount(r.net), 0n), "Excluded; inspect service dates and credits below."]);
  }
  rows.push(["Unallocated net", "", { formula: "B6-SUM(C" + (last + 3) + ":C" + rows.length + ")" }, "Expected zero; separate from ledger variance."]);
  rows.push([], ["Other current rows", "Site", "Account", "Contract", "Invoice", "Net", "Source", "From", "Through"]);
  for (const r of other) rows.push([r.origin, r.site, r.account, r.contract, r.invoice, amount(r.net), ref(r), r.from, r.through]);
  rows.push([], ["Renewal evidence", "Account", "Contract", "Claim", "Source"]);
  for (const r of renewals) rows.push([renewed.has(r.account) ? "Counted" : "Not counted", r.account, r.contract, r.renewed ? "Yes" : "No", ref(r)]);
  rows.push([], ["Crosswalk", "Before", "After", "Effective", "Source"]);
  for (const m of mappings) rows.push(["Verify dispatch", m.before, m.after, m.effective, ref(m)]);
  rows.push([], ["Source key", "Document", "Version", "Sheet", "Columns", "Known at", "SHA-256"]);
  for (const s of sources) rows.push([s.key, s.documentId, s.versionId, s.sheet, s.columns, s.knownAt, s.sha256]);
  const dependencyDigest = semanticHash(cut);
  rows.push(["Cut SHA-256", dependencyDigest]);
  const bytes = retentionWorkbook(rows, header, last);
  ensure(Date.now() < expires, "RETENTION_EXPIRED");
  return { bytes, sha256: sha256(bytes), dependencyDigest, expires, executable: false as const,
    accounts: byAccount.size, renewed: renewed.size, direct, remapped, unresolved, billing, question, valuation,
    comparableNet: String(comparable), contribution: knownContribution ? String(contribution) : null,
    priorContribution: priorContribution?.toString() ?? null };
}

// The owner must independently reread and authorize the cut and destination.
// A matching digest is only a dependency check, never a delivery grant.
export function assertRetentionCurrent(draft: ReturnType<typeof prepareRetentionWorkpaper>, fresh: RetentionCut, recipientId: string) {
  ensure(Date.now() < draft.expires && fresh.expires === draft.expires && fresh.recipientId === recipientId &&
    semanticHash(fresh) === draft.dependencyDigest && sha256(draft.bytes) === draft.sha256, "RETENTION_RECHECK_REQUIRED");
}
