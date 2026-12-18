import { sha256 } from "@finnor/planning";
import { FinancialSemanticsSchema, type TenantContext } from "@finnor/shared-types";
import { z } from "zod";
import { commercialEnvelope, appendCommercialRecord, commercialHead, coverageForBatch, entitledToRecord,
  metrics } from "@finnor/private-equity/src/capital-formation/commercial-records";
import { createFinancialEvidenceBatch } from "@finnor/private-equity/src/document-financial-review";
import type { CoverageReaders } from "@finnor/private-equity/src/financial-evidence";
import { financingBasisGap, mandate, reviewFinancingChange } from "./commercial-origination";
import { readCommercialReview } from "./commercial-review";

type Link = Parameters<typeof reviewFinancingChange>[0] & { reviewedDigest?: string };
type Owners = Pick<Parameters<typeof reviewFinancingChange>[2], "term"> & {
  readPinnedLink(ctx: TenantContext, workId: string): Promise<Link | null>;
  coverage: CoverageReaders | (() => CoverageReaders);
};

export async function readCommercialFinancingReview(ctx: TenantContext, workId: string, owners: Owners, signal?: AbortSignal) {
  if (!ctx.employeeId || ctx.employeeId !== ctx.userId) return null;
  const link = await owners.readPinnedLink(ctx, workId);
  if (!link) return null;
  const { mandate, pins } = link;
  if (mandate.tenantId !== ctx.tenantId || mandate.principalId !== ctx.employeeId || mandate.workId !== workId
      || mandate.evidenceWorkId === workId) return null;
  const deadline = Math.min(mandate.originalDeadline, mandate.optionDeadline, mandate.expires);
  const linkDigest = sha256(link);
  const readActive = async () => {
    signal?.throwIfAborted();
    const active = await readCommercialReview(ctx, workId, signal);
    if (!active || active.workInputId !== mandate.workInputId || active.decisionDigest !== mandate.decisionId
        || active.authorityRevision !== mandate.rightsRevision || Date.parse(active.deadlineAt) !== mandate.originalDeadline
        || Date.now() >= deadline) return null;
    return active;
  };
  const active = await readActive();
  if (!active) return null;
  const batch = createFinancialEvidenceBatch({auth:ctx}, mandate.evidenceWorkId, signal);
  const readEvidence = async () => {
    if (metrics.some(metric => pins[metric]?.metric !== metric)) return null;
    const observations = await batch(metrics.map(metric => ({metric, basis:pins[metric].basis, deadline})),
      typeof owners.coverage === "function" ? owners.coverage() : owners.coverage);
    const result = metrics.map((metric, index) => {
      const pin = pins[metric], read = observations[index]!;
      if (read.scope.workId !== mandate.evidenceWorkId || read.scope.rightsRevision !== mandate.rightsRevision
          || (link.reviewedDigest !== undefined && read.reviewedDigest !== link.reviewedDigest)
          || sha256({ metric: read.scope.question.metric, basis: read.scope.question.basis,
            reviewBindingDigest: read.reviewBindingDigest }) !== sha256(pin)) return null;
      return [metric, read] as const;
    });
    if (result.some(item => !item)) return null;
    return Object.fromEntries(result.filter(item => item !== null)) as Parameters<typeof reviewFinancingChange>[1];
  };
  const reads = await readEvidence();
  if (!reads) return null;
  const result = reviewFinancingChange(link, reads, { term: owners.term, now: Date.now,
    current: candidate => sha256(candidate) === linkDigest });
  if (!result) return null;
  const refreshedReads = await readEvidence();
  const currentLink = await owners.readPinnedLink(ctx, workId);
  const currentActive = await readActive();
  if (!currentLink || sha256(currentLink) !== linkDigest || currentActive?.planRevisionId !== active.planRevisionId
      || !refreshedReads || sha256(refreshedReads) !== sha256(reads) || Date.now() >= result.latestExclusive) return null;
  return result;
}

const pinsSchema = z.record(z.enum(metrics), z.strictObject({
  metric: z.enum(metrics), basis: FinancialSemanticsSchema, reviewBindingDigest: z.string().regex(/^[a-f0-9]{64}$/),
}));

type SignedStatement = z.infer<typeof commercialEnvelope>["statement"];

function mandateOf(s: SignedStatement) {
  if (s.source.kind !== "mandate") return null;
  const parsed = mandate.safeParse(s.source.mandate);
  if (!parsed.success) return null;
  const m = parsed.data;
  if (m.tenantId !== s.tenantId || m.principalId !== s.principalId || m.entityId !== s.entityId
      || m.workId !== s.workId || m.evidenceWorkId !== s.evidenceWorkId || m.expires !== s.expires
      || m.rightsRevision !== s.rightsRevision || !z.uuid().safeParse(m.workInputId).success) return null;
  return m;
}

async function readPinnedLink(ctx: TenantContext, workId: string) {
  const head = await commercialHead(ctx, workId, "mandate");
  if (!head || head.source.kind !== "mandate") return null;
  const m = mandateOf(head);
  const parsed = pinsSchema.safeParse(head.pins);
  if (!m || !parsed.success) return null;
  const { bases, reviewedDigest } = head.source;
  if (!metrics.every(metric => sha256(parsed.data[metric].basis) === sha256(bases[metric]))) return null;
  return { mandate: m, pins: parsed.data, reviewedDigest, revision: head.revision, mandateDigest: head.digest };
}

async function termsFor(ctx: TenantContext, workId: string, m: Link["mandate"]) {
  async function read(kind: "seller" | "lender") {
    const row = await commercialHead(ctx, workId, kind);
    if (!row || row.source.kind !== kind || row.evidenceWorkId !== m.evidenceWorkId || row.entityId !== m.entityId) return null;
    return { owner: row.owner, cut: row.source.cut, ref: row.source.ref, effectiveAt: row.effectiveAt,
      expires: row.expires, enforceable: row.source.disposition === "binding", disposition: row.source.disposition,
      revision: row.revision, mandateRevision: row.source.mandateRevision, digest: row.digest };
  }
  const [seller, lender] = await Promise.all([read("seller"), read("lender")]);
  return { seller, lender };
}

export async function readSignedCommercialReview(ctx: TenantContext, workId: string, signal?: AbortSignal) {
  const active = await readCommercialReview(ctx, workId, signal);
  if (!active) return null;
  const link = await readPinnedLink(ctx, workId);
  if (!link) return { ...active, financing: null };
  const terms = await termsFor(ctx, workId, link.mandate);
  const financing = await readCommercialFinancingReview(ctx, workId, {
    readPinnedLink, coverage: () => coverageForBatch(ctx, workId),
    term: kind => terms[kind]?.mandateRevision === link.revision ? terms[kind] : null,
  }, signal);
  const current = await readPinnedLink(ctx, workId);
  if (!financing || !current || sha256(link) !== sha256(current) || active.decisionDigest !== financing.decisionId
      || sha256(terms) !== sha256(await termsFor(ctx, workId, link.mandate))) return null;
  const dispositions = (["seller","lender"] as const).map(kind => {
    const t = terms[kind];
    return { kind, digest: t?.digest, status: !t ? "unavailable"
      : t.mandateRevision !== link.revision || t.cut !== financing.cut ? "superseded"
      : t.expires <= financing.deadline ? "expires-before-completion" : t.disposition };
  });
  const latestExclusive = new Date(Math.min(Date.parse(active.latestExclusive), financing.latestExclusive)).toISOString();
  return { ...active, latestExclusive, financing: { ...financing, currency: link.mandate.currency, dispositions, revision: link.revision,
    mandateDigest: link.mandateDigest } };
}

async function issuePins(ctx: TenantContext, s: SignedStatement, signal: AbortSignal) {
  const m = mandateOf(s);
  if (!m || s.source.kind !== "mandate") return null;
  const { bases, reviewedDigest } = s.source;
  const deadline = Math.min(m.originalDeadline, m.optionDeadline, m.expires);
  if (Date.now() >= deadline || deadline - Date.now() > 2147483647) return null;
  const observations = await createFinancialEvidenceBatch({auth:ctx}, m.evidenceWorkId, signal)(
    metrics.map(metric => ({ metric, basis:bases[metric], deadline })), coverageForBatch(ctx, m.workId));
  const rows = metrics.map((metric,index) => {
    const basis = bases[metric], read = observations[index]!;
    if (read.currentDigest !== reviewedDigest || read.reviewedDigest !== reviewedDigest) return null;
    return { metric, pin: { metric, basis, reviewBindingDigest: read.reviewBindingDigest }, read };
  });
  const verified = rows.filter(r => r !== null);
  const pins = pinsSchema.safeParse(Object.fromEntries(verified.map(r => [r.metric, r.pin])));
  if (!pins.success) return null;
  const link = { mandate: m, pins: pins.data };
  const reads = Object.fromEntries(verified.map(r => [r.metric, r.read])) as Parameters<typeof reviewFinancingChange>[1];
  const review = reviewFinancingChange(link, reads, { term: () => null, now: Date.now, current: candidate => candidate === link });
  return review ? link : null;
}

export async function recordCommercialFinancing(ctx: TenantContext, workId: string, input: unknown, signal: AbortSignal) {
  const parsed = commercialEnvelope.safeParse(input);
  if (!parsed.success || !await entitledToRecord(ctx, workId, parsed.data)) return null;
  const s = parsed.data.statement;
  const active = await readCommercialReview(ctx, s.workId, signal);
  if (!active?.economics || !("indication" in active.economics)
      || active.authorityRevision !== s.rightsRevision || typeof active.planRevisionId !== "string") return null;
  let link: Link | null = null;
  if (s.source.kind === "mandate") {
    const m = mandateOf(s);
    if (!m || m.workInputId !== active.workInputId || m.decisionId !== active.decisionDigest
        || m.originalDeadline !== Date.parse(active.deadlineAt) || m.currency !== active.economics.currency
        || m.optionDeadline > Date.parse(active.latestExclusive)) return null;
    const evidenceGap = financingBasisGap(s.source.bases, Date.now());
    if (evidenceGap) return { evidenceGap };
    link = await issuePins(ctx, s, signal);
    if (!link) return null;
  } else if (s.source.kind === "seller" || s.source.kind === "lender") {
    const current = await readSignedCommercialReview(ctx, s.workId, signal);
    const term = s.source;
    if (!current?.financing || current.financing.cut !== term.cut || current.financing.revision !== term.mandateRevision
        || current.financing.evidenceWorkId !== s.evidenceWorkId
        || current.financing.evidence.some(r => r.fact.documentId === term.ref || r.fact.occurrence === term.ref
          || r.fact.versionId === term.ref || r.fact.sha256 === term.ref)) return null;
  }
  const carriesPrior = (value: unknown) => {
    const previous = commercialEnvelope.safeParse(value);
    const prior = previous.success && mandateOf(previous.data.statement);
    return !!prior && !!link && prior.currency === link.mandate.currency
      && (["priorOutflow", "otherwiseDue", "protectedCash"] as const)
        .every(field => BigInt(link.mandate.terms[field]) >= BigInt(prior.terms[field]));
  };
  const refreshed = await readCommercialReview(ctx, s.workId, signal);
  if (!refreshed || refreshed.planRevisionId !== active.planRevisionId || refreshed.decisionDigest !== active.decisionDigest
      || Date.now() >= Date.parse(active.latestExclusive)
      || !await appendCommercialRecord(ctx, workId, parsed.data, link?.pins ?? null, {
        workInputId: active.workInputId, planRevisionId: active.planRevisionId, latestExclusive: active.latestExclusive, carriesPrior,
      }, signal)) return null;
  return { workId, kind: s.source.kind, revision: s.revision, link, authorityGranted: false };
}
