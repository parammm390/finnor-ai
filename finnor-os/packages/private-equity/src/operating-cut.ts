import { withTenantTransaction, DOCUMENT_SOURCE_REVISION_EVENT, DOCUMENT_SOURCE_REVISION_SOURCE,
  type IntegrationEventInput } from "@finnor/db";
import { loadDocumentVersion } from "@finnor/data-platform";
import { semanticHash, sha256 } from "@finnor/ooxml";
import { operatingFields, type OperatingCutV1, type OperatingFact, type OperatingMetric,
  type OperatingAmount, type OperatingDecision, type OperatingSource,
  type OperatingObservation, type OperatingReconciliation, type OperatingResult, type OperatingDependent } from "../../shared-types/src/operating-cut-v1";
import type { CoverageReaders, ReportedAmount, FinancialQuestion } from "./financial-evidence";
import { MAX_REGISTERED_WORKBOOK_ROWS, parseRegisteredFinancialDocument, type RegisteredRange } from "./evidence-execution/documents-parser";
import { exactScale, parseExact } from "./evidence-execution/exact";
import { PeDomainError, type PeMutationContext } from "./types";

export const invoiceGapMetric = "operating.invoice-gap.v1";
export const businessMetric = "operating.business.v1";
type Scope = Parameters<CoverageReaders["enumerate"]>[0];
type Source = { documentId: string; versionId: string | null; sha256: string | null };
type Version = {
  documentId: string; committed: string | null;
  id: string; ordinal: number; parent: string | null; digest: string; recorded: string;
  learned: string | null; size: number; input: string; workVersion: string; sourceRevision: string;
};
type ReadContext = {
  sources: Source[]; owners: CoverageReaders; validUntil: number; now: () => number;
};
const roles: OperatingMetric[] = ["contractUnitPrice", "fulfilledUnits", "invoiceUnitPrice", "acceptedAmendmentUnitPrice", "orderedUnits"];
const denied = () => new PeDomainError("PE_ENTITY_NOT_FOUND", "Work not found");
const sorted = (items: string[]) => [...items].sort();
function same(a: string[], b: string[]) {
  const right = sorted(b);
  return a.length === b.length && sorted(a).every((value, index) => value === right[index]);
}

/** The occurrence is an immutable row of one version, never an invoice number.
 * Identical retrievals count once. A second economic origin requires resolution. */
export function reconcileOperatingFacts(facts: OperatingFact[], roster: string[], complete: boolean,
  scopeDigest: string, expires: number, business: boolean) {
  const distinct = new Map(facts.map(fact => [semanticHash(fact), fact]));
  const ordered = sorted([...distinct.keys()]).map(k => distinct.get(k)!);
  const covered = complete && new Set(roster).size === roster.length && same(roster, ordered.map(f => f.occurrence));
  const visible = covered ? ordered : [];
  const { results, observations, missing, disputes, reconciliation } = evaluateOperatingDecisions(visible, scopeDigest, expires, covered, business);
  const billing = results[0]!;
  const status: OperatingCutV1["status"] = !covered || billing.status === "HELD" ? "PARTIAL" : billing.status;
  return { facts: visible, coverage: { complete: covered, missing }, reconciliation, results, observations, disputes, status, amount: billing.amount };
}

// A signed question admits one external organization, instrument (order/line),
// effective period and bounded workbook population. Historical cuts must be explicitly enumerated
// by the current register too. Neither a cached receipt nor a client date suffices.
async function permission(ctx: ReadContext, scope: Scope) {
  const [custodian, register] = await Promise.all([
    ctx.owners.authenticate(structuredClone(scope)), ctx.owners.enumerate(structuredClone(scope)),
  ]);
  const subject = semanticHash(scope);
  const matches = (docs: Source[]) => same(docs.map(semanticHash), ctx.sources.map(semanticHash));
  const time = ctx.now();
  if (!custodian || !register || !custodian.issuer.trim() || !register.owner.trim() || !register.revision.trim() ||
      custodian.scope !== subject || register.scope !== subject || !matches(custodian.documents) || !matches(register.documents) ||
      new Set([custodian.issuer, register.owner, scope.principalId].map(id => id.trim().toLowerCase())).size !== 3 ||
      custodian.issuer.trim() !== custodian.issuer || register.owner.trim() !== register.owner ||
      register.revision.trim() !== register.revision || !Number.isSafeInteger(register.asOf) || register.asOf <= 0 || register.asOf > time ||
      ![scope.question.deadline, ctx.validUntil, custodian.expires, register.expires].every(t => Number.isSafeInteger(t) && t > time))
    throw denied();
  return { issuer: custodian.issuer, owner: register.owner, revision: register.revision, asOf: register.asOf,
    occurrences: sorted(register.occurrences), complete: register.complete === true,
    expires: Math.min(scope.question.deadline, ctx.validUntil, custodian.expires, register.expires) };
}

/** Input is the committed parent chain, newest descendant first. PostgreSQL
 * renders UTC to six fractional digits. Keep those digits at the cutoff. */
export function asKnown<T extends { learned: string | null }>(lineage: T[], knowledgeAt: string) {
  const cutoff = new Date(knowledgeAt).toISOString().replace("Z", "000Z");
  if (lineage.some(v => !v.learned)) return null;
  return lineage.find(v => v.learned! <= cutoff) ?? null;
}

// One snapshot and one query per pass, regardless of the number of rows or
// registered workbooks. A trusted comparison-and-swap notice and the actual
// parent chain must agree. A missing prefix is never a valid historical cut.
async function selectedVersions(scope: Scope, sources: Source[], at: string, historical: boolean) {
  return withTenantTransaction(scope.tenantId, { userId: scope.principalId, readOnly: true, isolation: "repeatable read" },
    async (_, client) => {
      const { rows } = await client.query<Version>(`
        WITH RECURSIVE requested AS (
          SELECT * FROM jsonb_to_recordset($2::jsonb) AS d("documentId" uuid,"versionId" uuid,sha256 text)
        ), lineage AS (
          SELECT v.document_id,v.id,v.parent_version_id,0 AS depth FROM requested d
          JOIN finnor_os.document_version_heads h ON h.tenant_id=$1 AND h.document_id=d."documentId"
            AND h.kind='current' AND h.head_key='default' AND h.version_id=d."versionId"
          JOIN finnor_os.document_versions v ON v.tenant_id=h.tenant_id AND v.document_id=h.document_id
            AND v.id=h.version_id AND v.byte_sha256=d.sha256
          UNION ALL
          SELECT v.document_id,v.id,v.parent_version_id,l.depth+1 FROM lineage l
          JOIN finnor_os.document_versions v ON v.id=l.parent_version_id AND v.tenant_id=$1 AND v.document_id=l.document_id
          WHERE l.depth<64
        ), revisions AS MATERIALIZED (
          SELECT d."documentId" AS doc,e.payload FROM requested d CROSS JOIN LATERAL (
            SELECT payload FROM finnor_os.integration_events
            WHERE tenant_id=$1 AND resource_type='document' AND resource_id=d."documentId"
              AND event_type='document.source_revision' AND source='artifact_custody'
              AND application_ref='current:default' AND trust_class='trusted_runtime' LIMIT 65
          ) e
        ), observed AS (
          SELECT v.document_id AS "documentId",v.id,v.version_ordinal AS ordinal,v.parent_version_id AS parent,
            v.byte_sha256 AS digest,v.size_bytes AS size,v.created_at,l.depth,v.origin,v.format,
            r.revision::text AS "sourceRevision",
            CASE WHEN current_setting('track_commit_timestamp')='on'
              AND (SELECT count(*) FROM revisions WHERE doc=v.document_id)=count(*) OVER (PARTITION BY v.document_id)
              AND EXISTS (SELECT FROM revisions e WHERE e.doc=v.document_id AND e.payload->>'versionId'=v.id::text
                AND e.payload->>'byteSha256'=v.byte_sha256
                AND e.payload->>'previousVersionId' IS NOT DISTINCT FROM v.parent_version_id::text)
              THEN pg_xact_commit_timestamp(v.xmin) END AS committed,
            binding.bound_at, finnor_os.current_work_input_id(w.tenant_id,w.id) AS input,w.xmin::text AS "workVersion"
          FROM lineage l JOIN finnor_os.document_versions v ON v.id=l.id AND v.tenant_id=$1 AND v.document_id=l.document_id
          JOIN finnor_os.works w ON w.tenant_id=$1 AND w.id=$3 AND w.created_by=$4 AND w.status='completed'
          JOIN finnor_os.users u ON u.tenant_id=w.tenant_id AND u.id=w.created_by AND u.status='active' AND u.role='owner'
          JOIN finnor_os.authority_states a ON a.tenant_id=w.tenant_id AND a.revision=$5
          JOIN finnor_os.p4_source_revisions r ON r.tenant_id=w.tenant_id AND r.key='document:'||v.document_id::text AND r.revision>0
          LEFT JOIN LATERAL (
            SELECT CASE WHEN count(committed_at)=count(*) THEN min(greatest(created_at,committed_at)) END AS bound_at
            FROM (
              SELECT b.created_at, CASE WHEN current_setting('track_commit_timestamp')='on'
                THEN pg_xact_commit_timestamp(b.xmin) END AS committed_at
              FROM finnor_os.artifact_bindings b WHERE b.tenant_id=$1 AND b.version_id=v.id
                AND b.target_kind='canonical_entity' AND b.target_entity_type='external_organization' AND b.target_id=$6
            ) bindings
          ) binding ON true
        )
        SELECT "documentId",id,ordinal,parent,digest,size,input,"workVersion","sourceRevision",
          to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recorded,
          to_char(committed AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS committed,
          CASE WHEN committed IS NOT NULL AND bound_at IS NOT NULL AND origin='manual_upload' AND format='xlsx'
            THEN to_char(greatest(created_at,committed,bound_at) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END AS learned
        FROM observed ORDER BY "documentId",depth`, [scope.tenantId, JSON.stringify(sources),
        scope.workId, scope.principalId, scope.rightsRevision, scope.root.entityId]);
      const selected: Version[] = [];
      for (const source of sources) {
        const chain = rows.filter(v => v.documentId === source.documentId);
        if (!chain[0]?.input || chain[0].id !== source.versionId) throw denied();
        if (chain.length > 64 || chain.at(-1)?.parent || chain.some(row => !row.learned)) return null;
        const version = asKnown(chain, at);
        if (!historical && version?.id !== source.versionId) return null;
        if (version) selected.push(version);
      }
      return selected;
    });
}

// A second system may give the same column a different exact name. Only
// documented aliases sharing the same units participate. Never fold local IDs.
const aliases = new Map<string, OperatingMetric>([
  ["unit_price_agreed", "contractUnitPrice"], ["qty_delivered", "fulfilledUnits"],
  ["unit_price_billed", "invoiceUnitPrice"], ["credit_note", "invoiceCredit"],
  ["cash_applied", "collectedCash"], ["supplier_bps", "agreedRebateBps"],
  ["eligible_spend", "eligiblePurchase"], ["credit_accepted", "acceptedSupplierCredit"],
  ["ap_applied", "payableApplication"],
]);
const repeatable = new Set<OperatingMetric>(["invoiceCredit", "collectedCash", "eligiblePurchase",
  "acceptedSupplierCredit", "payableApplication", "postedCredit", "incrementalCost", "serviceReceipt"]);
const money = (minor: bigint): OperatingAmount => ({ minor: minor.toString(), currency: "USD", scale: 2 });
const isField = (name: string): name is OperatingMetric => Object.hasOwn(operatingFields, name);

// One signed subject + instrument binds the customer line and/or supplier
// agreement. An additive record can carry an immutable local posting ID after
// '#'. A bare instrument denotes a declared total. Never mix totals and detail.
function asFact(scope: Scope, v: Version, row: ReportedAmount, metric: OperatingMetric): OperatingFact | null {
  const w = row.witness, basis = scope.question.basis;
  const unit = operatingFields[metric][1];
  const monetary = unit === "USD-cent" || unit === "USD-cent/service-unit";
  const instrument = w.semantics?.instrument;
  if (!instrument || !v.learned || !v.committed) return null;
  const detail = instrument !== basis.instrument;
  if (detail && (!repeatable.has(metric) || !instrument.startsWith(basis.instrument + "#") ||
      !/^[A-Za-z0-9_.:/-]+$/.test(instrument.slice(basis.instrument.length + 1)))) return null;
  const expected = monetary ? { ...basis, instrument } : { ...basis, instrument, unit: "count", currencyCode: null };
  if (w.owner !== "S1_BOUND_DOCUMENT_VERSION" || w.recordId !== v.documentId ||
      w.version !== v.id || w.contentDigest !== v.digest || w.sourceKind !== "xlsx" ||
      w.anchor.sheet !== "Financials" || !w.anchor.cell || !w.semantics || typeof w.rawValue !== "string" ||
      semanticHash(w.semantics) !== semanticHash(expected) || row.value.length > 128 ||
      exactScale(w.rawValue, w.semantics.scale, w.semantics.sign) !== row.value) return null;
  const { n, s } = parseExact(row.value);
  if (s > (monetary ? 2 : 0) || (!monetary && n < 0n) || (unit === "indicator" && n > 1n) ||
      (unit === "basis-point" && n > 10000n)) return null;
  const quantity = monetary ? n * 10n ** BigInt(2 - s) : n;
  return { metric, sourceMetric: row.metric, origin: instrument, owner: w.owner, documentId: v.documentId,
    versionId: v.id, revision: v.ordinal, supersedes: v.parent, sha256: v.digest, occurrence: w.id, basis: w.semantics,
    anchor: { sheet: w.anchor.sheet, cell: w.anchor.cell }, recordedAt: v.recorded, committedAt: v.committed,
    learnedAt: v.learned, quantity: String(quantity), unit, ...(monetary ? { amount: money(quantity) } : {}) };
}

type Formula = {
  decision: OperatingDecision;
  requires: OperatingMetric[];
  calculate?: (get: (metric: OperatingMetric) => bigint) => bigint | null;
};

/** A complete register identifies the searched population. It never turns a
 * missing credit, collection, cost, posting or approval into a zero. */
export function evaluateOperatingDecisions(facts: OperatingFact[], scopeDigest: string, expires: number,
  complete: boolean, business = true) {
  const byRole = new Map<OperatingMetric, OperatingFact[]>();
  const origins = new Map<OperatingMetric, Map<string, string>>();
  const conflicts = new Set<OperatingMetric>();
  for (const f of facts) {
    const rows = byRole.get(f.metric) ?? [];
    rows.push(f);
    byRole.set(f.metric, rows);
    const values = origins.get(f.metric) ?? new Map<string, string>();
    const key = f.origin ?? f.basis.instrument;
    if (values.has(key) && values.get(key) !== f.quantity) conflicts.add(f.metric);
    values.set(key, f.quantity);
    origins.set(f.metric, values);
  }
  const totals = new Map<OperatingMetric, bigint>();
  for (const [role, values] of origins) {
    if (values.size > 1 && (!repeatable.has(role) || [...values.keys()].some(id => !id.includes("#"))))
      conflicts.add(role);
    totals.set(role, [...values.values()].reduce((sum, value) => sum + BigInt(value), 0n));
  }
  const reconciliation: OperatingReconciliation[] = [...origins.keys()].sort().map(metric => {
    const [owner, unit] = operatingFields[metric];
    const total = conflicts.has(metric) ? null : totals.get(metric)!;
    return { metric, owner, unit, originCount: origins.get(metric)!.size,
      occurrences: sorted([...new Set(byRole.get(metric)!.map(f => f.occurrence))]),
      quantity: total === null ? null : total.toString(),
      amount: total !== null && unit.startsWith("USD-cent") ? money(total) : null };
  });
  const price = totals.has("acceptedAmendmentUnitPrice") ? "acceptedAmendmentUnitPrice" : "contractUnitPrice";
  const billing: OperatingMetric[] = ["contractUnitPrice", "fulfilledUnits", "invoiceUnitPrice"];
  if (price !== "contractUnitPrice") billing.push(price);
  if (totals.has("orderedUnits")) billing.push("orderedUnits");
  const order: OperatingMetric[] = ["fulfilledUnits", "invoiceUnitPrice"];
  const amountDue: Formula["calculate"] = get => get("fulfilledUnits") * get("invoiceUnitPrice");
  const rebate: Formula["calculate"] = get => {
    const product = get("eligiblePurchase") * get("agreedRebateBps");
    return product % 10000n === 0n ? product / 10000n : null;
  };
  const booking: OperatingMetric[] = ["controllerPolicyApproved", "bookedService", "postedCredit"];
  const operational: OperatingMetric[] = ["signedAgreement", "siteReady", "powerReady", "equipmentReady",
    "resourceReserved", "customerReady"];
  const delivered: OperatingMetric[] = ["activated", "serviceTelemetry", "customerAccepted"];
  const formulas: Formula[] = [
    { decision: "billingDifference", requires: billing,
      calculate: get => get("fulfilledUnits") * (get(price) - get("invoiceUnitPrice")) },
    { decision: "grossInvoice", requires: order, calculate: amountDue },
    { decision: "openReceivable", requires: [...order, "invoiceCredit", "collectedCash"],
      calculate: get => amountDue(get)! - get("invoiceCredit") - get("collectedCash") },
    { decision: "expectedRebate", requires: ["agreedRebateBps", "eligiblePurchase"], calculate: rebate },
    { decision: "unacceptedRebate", requires: ["agreedRebateBps", "eligiblePurchase", "acceptedSupplierCredit"],
      calculate: get => {
        const expected = rebate(get);
        return expected === null ? null : expected - get("acceptedSupplierCredit");
      } },
    { decision: "unappliedCredit", requires: ["acceptedSupplierCredit", "payableApplication"],
      calculate: get => get("acceptedSupplierCredit") - get("payableApplication") },
    { decision: "netPosting", requires: booking, calculate: get => get("bookedService") - get("postedCredit") },
    // A proposal is not an accepted term. A receipt can precede delivery.
    // Neither a readiness report nor an accounting comparison attests to cash.
    { decision: "windowAmendment", requires: ["signedAgreement", "acceptedWindowEnd"] },
    { decision: "serviceReadiness", requires: operational },
    { decision: "observedService", requires: delivered },
    { decision: "receiptDifference", requires: [...booking, "serviceReceipt"],
      calculate: get => get("bookedService") - get("postedCredit") - get("serviceReceipt") },
    { decision: "illustrativeContribution", requires: [...booking, ...operational, ...delivered,
      "comparisonAccepted", "ordinaryRevenue", "incrementalCost"],
      calculate: get => get("bookedService") - get("postedCredit") - get("ordinaryRevenue") - get("incrementalCost") },
  ];
  const observations: OperatingObservation[] = [];
  const results: OperatingResult[] = [];
  const missingRoles = new Set<OperatingMetric>();
  for (const { decision, requires, calculate } of business ? formulas : formulas.slice(0, 1)) {
    const disputed = requires.filter(k => conflicts.has(k));
    const missing = requires.filter(k => !totals.has(k));
    const rejected = requires.filter(k => operatingFields[k][1] === "indicator" && totals.get(k) === 0n);
    const inconsistent = requires.includes("orderedUnits") && !missing.length &&
      totals.get("fulfilledUnits")! > totals.get("orderedUnits")!;
    const reason = !complete ? "COVERAGE" : disputed.length ? "CONFLICT" : rejected.length ? "REJECTED" :
      missing.length ? "MISSING" : inconsistent ? "INCONSISTENT" : null;
    const value = !reason && calculate ? calculate(k => totals.get(k)!) : null;
    const status = reason === "CONFLICT" ? "DISPUTED" : reason === "MISSING" ? "UNKNOWN" :
      reason || (calculate && value === null) ? "HELD" : "KNOWN";
    if (complete) for (const k of missing) missingRoles.add(k);
    if (status !== "KNOWN") {
      const need: OperatingMetric[] = !complete ? [] : disputed.length ? disputed : rejected.length ? rejected :
        missing.length ? missing : inconsistent ? ["orderedUnits", "fulfilledUnits"] : ["agreedRebateBps"];
      observations.push({ decision, reason: reason ?? "SUBCENT", missing: need,
        inputs: need.map(metric => ({ metric, owner: operatingFields[metric][0], unit: operatingFields[metric][1] })),
        owner: !complete ? "register" : !reason ? "controller" : operatingFields[need[0]!][0], by: expires });
    }
    const support = requires.flatMap(k => byRole.get(k) ?? []);
    const occurrences = sorted([...new Set(support.map(f => f.occurrence))]);
    const dependencyDigest = semanticHash({ scopeDigest, decision, status, requires,
      support: sorted([...new Set(support.map(semanticHash))]) });
    results.push({ decision, kind: calculate ? "amount" : "evidence", requires, status, occurrences, dependencyDigest, amount: value === null ? null : money(value) });
  }
  // Prefer an answer that one observation can unlock. A multi-field gap
  // retains every prerequisite instead of claiming the first one suffices.
  observations.sort((a,b) => a.missing.length - b.missing.length);
  return { results, observations, reconciliation, missing: [...missingRoles], disputes: [...conflicts].sort() };
}

async function verifiedRows(scope: Scope, documentId: string, v: Version) {
  const loaded = await withTenantTransaction(scope.tenantId, { userId: scope.principalId, readOnly: true },
    db => loadDocumentVersion(db, scope.tenantId, documentId, v.id));
  if (!loaded || loaded.bytes.length !== v.size || sha256(loaded.bytes) !== v.digest) throw denied();
  const parsed = await parseRegisteredFinancialDocument({ bytes: loaded.bytes, digest: v.digest, version: v.id,
    documentId, subject: { entityType: "external_organization", entityId: scope.root.entityId }, format: "xlsx" });
  const witnesses = new Map(parsed.witnesses.map(w => [w.id, w]));
  const rows = parsed.rows.map(row => {
    const witness = witnesses.get(row.witnessIds[0]!);
    if (!witness) throw denied();
    return { metric: row.metricKey.trim(), value: row.value, witness, knownAt: v.recorded, supersedes: v.parent };
  });
  return { rows, range: parsed.registeredRange, intact: parsed.registeredRange?.missing.length === 0 && !parsed.reasons.length &&
    parsed.sourceCounts.every(c => c.expected <= MAX_REGISTERED_WORKBOOK_ROWS && c.expected === c.actual) };
}

// Document content, authorized membership and business root are canonical.
// A release deadline, session refresh or new current revision on a faithful
// historical replay must not change the identity of the historical evidence.
type EvidenceVersion = Pick<Version, "id" | "digest">;
export function operatingEvidenceDigest(scopeDigest: string, owners: { issuer: string; owner: string; occurrences: string[] },
  versions: EvidenceVersion[], joined: Pick<OperatingCutV1, "coverage" | "facts">, causes: string[]) {
  return semanticHash({ scopeDigest, issuer: owners.issuer, owner: owners.owner, occurrences: sorted(owners.occurrences),
    versions: sorted(versions.map(v => semanticHash({ id: v.id, digest: v.digest }))),
    coverage: joined.coverage, facts: joined.facts, causes: sorted(causes) });
}

export function operatingQuestion(metric: string) {
  return [invoiceGapMetric, businessMetric].find(key => metric === key || metric.startsWith(key + "@"));
}

/** Called exclusively with the Work owner's reviewed catalog and two server
 * readers. Explicit history needs its own currently signed question and roster. */
export async function readOperatingCut(ctx: ReadContext & {
  rows: ReportedAmount[]; intact: boolean; ranges: (RegisteredRange & { documentId: string; versionId: string })[];
}, scope: Scope, asOf?: string, signal?: AbortSignal): Promise<OperatingCutV1> {
  signal?.throwIfAborted();
  const { basis, metric } = scope.question;
  const profile = operatingQuestion(metric);
  const business = profile === businessMetric;
  if (!profile || scope.root.entityType !== "external_organization" || scope.root.entityId !== basis.entityId ||
      scope.root.entityType !== basis.entityType || scope.use !== "diligence" ||
      metric !== (asOf === undefined ? profile : profile + "@" + asOf)) throw denied();
  const signed = await permission(ctx, scope);
  const registeredThrough = new Date(signed.asOf).toISOString();
  const knowledgeAt = asOf ?? registeredThrough;
  const k = Date.parse(knowledgeAt);
  if (!Number.isFinite(k) || new Date(k).toISOString() !== knowledgeAt || k > signed.asOf) throw denied();
  const blocked: string[] = [];
  const sources = [...ctx.sources].sort((a,b) => a.documentId < b.documentId ? -1 : a.documentId > b.documentId ? 1 : 0);
  const supported = basis.unit === "currency" && basis.currencyCode === "USD" && basis.scale === "1" &&
    basis.sign === "AS_RECORDED" && basis.consolidation === "STANDALONE" && basis.calendar === "GREGORIAN" &&
    basis.frequency === "instant" && basis.periodStart === basis.periodEnd && Date.parse(basis.periodEnd) <= k &&
    !!basis.instrument.trim() && basis.instrument === basis.instrument.trim() && (!business || !basis.instrument.includes("#"));
  if (!supported) blocked.push("UNSUPPORTED_LINE_BASIS");
  const validCatalog = sources.length > 0 && sources.length <= 6 &&
    new Set(sources.map(s => s.documentId)).size === sources.length && sources.every(s => s.versionId && s.sha256);
  if (!validCatalog) blocked.push("BOUND_WORKBOOKS_REQUIRED");
  const select = () => validCatalog && supported ? selectedVersions(scope, sources, knowledgeAt, asOf !== undefined) : null;
  const versions = await select();
  const facts: OperatingFact[] = [];
  const admitted: OperatingSource[] = [];
  if (!versions?.length || versions.some(v => v.size > 2_000_000) || versions.reduce((n,v) => n + v.size, 0) > 4_000_000) {
    if (!blocked.length) blocked.push("VERSION_OR_COMMIT_UNAVAILABLE");
  } else if (!signed.complete || !signed.occurrences.length ||
      !signed.occurrences.every(id => versions.some(v => id.startsWith("xlsx:" + v.id + ":")))) {
    blocked.push("REGISTER_INCOMPLETE");
  } else {
    for (const v of versions) {
      signal?.throwIfAborted();
      const range = ctx.ranges.find(r => r.documentId === v.documentId && r.versionId === v.id);
      // The generic reviewer marks conflicts as gaps. Reparse those immutable
      // bytes so a local dispute can retain both witnesses without trusting a hole.
      const input = range && ctx.intact ? {
        range, rows: ctx.rows.filter(r => r.witness.version === v.id), intact: !range.missing.length,
      } : await verifiedRows(scope, v.documentId, v);
      const r = input.range;
      const complete = !!r && r.sheet === "Financials" && input.intact && input.rows.length <= MAX_REGISTERED_WORKBOOK_ROWS;
      const start = facts.length;
      if (!complete) blocked.push("RANGE_INCOMPLETE");
      else for (const row of input.rows) {
        const role = isField(row.metric) ? row.metric : aliases.get(row.metric);
        if (!role || (!business && !roles.includes(role))) continue;
        // The legacy question is scoped to one line. A different instrument
        // is never an alias, even if it uses the same supplier or unit price.
        const instrument = row.witness.semantics?.instrument;
        if (instrument !== basis.instrument && !(business && instrument?.startsWith(basis.instrument + "#"))) continue;
        const fact = asFact(scope, v, row, role);
        if (fact) facts.push(fact);
        else blocked.push("AMBIGUOUS_LINE_OR_UNIT");
      }
      admitted.push({ documentId: v.documentId, versionId: v.id, sha256: v.digest, supersedes: v.parent,
        key: "document:" + v.documentId, revision: v.sourceRevision, learnedAt: v.learned!, complete,
        recordedAt: v.recorded, committedAt: v.committed!, timeZone: "UTC",
        visibilityLagMs: Date.parse(v.learned!) - Date.parse(v.recorded),
        occurrences: facts.length - start, range: r ? { sheet: r.sheet, firstRow: r.firstRow, lastRow: r.lastRow, missing: r.missing } : null });
    }
  }
  const first = versions?.[0];
  const binding = { tenantId: scope.tenantId, principalId: scope.principalId, workId: scope.workId,
    entityId: scope.root.entityId, purpose: scope.use, rightsRevision: scope.rightsRevision,
    inputId: first?.input ?? null, workVersion: first?.workVersion ?? null };
  // Route a new Work revision to the previous pins without exposing or comparing
  // another employee's, entity's or question's dependencies on this document.
  const bindingDigest = semanticHash({ schema: "operating-cut.v1", metric: profile, tenant: scope.tenantId,
    work: scope.workId, actor: scope.principalId, purpose: scope.use, root: scope.root, basis });
  const scopeDigest = semanticHash({ bindingDigest, input: binding.inputId, workVersion: binding.workVersion });
  const joined = reconcileOperatingFacts(facts, signed.occurrences, blocked.length === 0, scopeDigest, signed.expires, business);
  if (!joined.coverage.complete) blocked.push("POPULATION_UNPROVEN");
  if (joined.disputes.length) blocked.push("COMPETING_ORIGINS");
  if (joined.coverage.missing.length) blocked.push("MISSING_FACT");
  const causes = sorted([...new Set(blocked)]);
  const coverage = { ...joined.coverage, range: admitted.length === 1 ? admitted[0]!.range : null };
  const cutDigest = operatingEvidenceDigest(scopeDigest, signed, versions ?? [], { coverage, facts: joined.facts }, causes);
  const sourceRevision = versions?.length === 1 ? first!.sourceRevision : null;
  const authorizationDigest = semanticHash({ cutDigest, knowledgeAt, rights: scope.rightsRevision,
    revisions: admitted.map(d => d.revision), register: signed.revision, sources, expires: signed.expires });
  const sourceKeys = admitted.map(s => s.key);
  const references = asOf === undefined && coverage.complete ? joined.results
    .filter(r => r.status === "KNOWN")
    .map(({ decision, dependencyDigest }) => ({ bindingDigest, scopeDigest, cutDigest, decision, sourceKeys,
      dependencyDigest: semanticHash({ dependencyDigest, custodian: signed.issuer, register: signed.owner }),
      rightsRevision: scope.rightsRevision })) : [];
  const next = joined.observations[0];
  const nextCheck = next ? { owner: next.owner, by: next.by } : null;
  if (semanticHash(await select()) !== semanticHash(versions) ||
      semanticHash(await permission(ctx, scope)) !== semanticHash(signed)) throw denied();
  signal?.throwIfAborted();
  return { schema: "operating-cut.v1", ...joined, coverage, sources: admitted, references,
    effective: basis, knowledgeAt, registeredThrough, mode: asOf === undefined ? "current" : "historical", expiresAt: signed.expires,
    binding, bindingDigest, scopeDigest, cutDigest, authorizationDigest, sourceRevision, custodian: signed.issuer, register: signed.owner,
    blocked: causes, nextCheck, executable: false };
}

/** A server-owned reverse index for one set of existing decisions. It never
 * caches amounts or permissions. Rebuild it from persisted pins after restart.
 * A document event selects work to revisit, never evidence for its answer. */
export function indexOperatingDependencies(dependencies: readonly OperatingDependent[]) {
  const index = new Map<string, OperatingDependent[]>();
  for (const item of dependencies) {
    // Copy the only mutable field once. No JSON serialization, deep clone
    // per document, or retained pointer into the caller's mutable pin.
    const pin = { ...item.pin, sourceKeys: item.pin.sourceKeys.slice() };
    const copy = { id: item.id, kind: item.kind, pin };
    for (const [i, source] of pin.sourceKeys.entries()) {
      // At most six current documents in one signed question.
      if (pin.sourceKeys.indexOf(source) !== i) continue;
      const key = pin.bindingDigest + "/" + source;
      const bucket = index.get(key) ?? [];
      bucket.push(copy);
      index.set(key, bucket);
    }
  }
  return index;
}

/** One native owner read for all affected references to this signed question.
 * Any denial, timeout or ambiguous binding rejects the whole read. An empty
 * change list is not a grant. The consumer must still authorize each release. */
export async function recheckOperatingDependencies(ctx: PeMutationContext, workId: string,
  question: FinancialQuestion, index: ReturnType<typeof indexOperatingDependencies>,
  event: Pick<IntegrationEventInput, "tenantId" | "source" | "eventType" | "resource" | "applicationRef" | "trustClass">,
  signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (event.tenantId !== ctx.auth.tenantId || event.eventType !== DOCUMENT_SOURCE_REVISION_EVENT ||
      event.source !== DOCUMENT_SOURCE_REVISION_SOURCE || event.resource?.type !== "document" ||
      event.applicationRef !== "current:default" || event.trustClass !== "trusted_runtime" ||
      operatingQuestion(question.metric) !== question.metric) throw denied();
  const key = "document:" + event.resource.id;
  const { readWorkFinancialEvidence } = await import("./document-financial-review");
  const { coverageForWork } = await import("./capital-formation/commercial-records");
  const evidence = await readWorkFinancialEvidence(ctx, workId, question, coverageForWork(ctx.auth), signal);
  if (!("operatingCut" in evidence)) throw denied();
  const cut = evidence.operatingCut;
  if (!cut || cut.mode !== "current" || !cut.sources.some(s => s.key === key)) throw denied();
  const bucket = index.get(cut.bindingDigest + "/" + key) ?? [];
  const current = new Map(cut.references.map(ref => [ref.decision, ref]));
  const affected = new Map<string, Pick<OperatingDependent, "kind" | "id">>();
  for (const { id, kind, pin } of bucket) {
    const result = current.get(pin.decision);
    if (!result || pin.scopeDigest !== cut.scopeDigest || result.dependencyDigest !== pin.dependencyDigest ||
        result.rightsRevision !== pin.rightsRevision)
      affected.set(JSON.stringify([kind, id]), { kind, id });
  }
  signal?.throwIfAborted();
  if (Date.now() >= cut.expiresAt) throw denied();
  return { affected: [...affected.values()], examined: bucket.length, executable: false as const };
}
