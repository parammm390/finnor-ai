import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { evaluateAuthority } from "@finnor/authority";
import { loadDocumentVersion, type DocumentVersion } from "@finnor/data-platform";
import { exactInstant, parseExactInstant, withTenant } from "@finnor/db";
import { sha256 } from "@finnor/planning";
import { ClosingObservationSchema, type ClosingObservation, type TenantContext } from "@finnor/shared-types";
import { z } from "zod";
import { closingDigest } from "../closing/compiler";
import { ClosingError, ClosingProfileSchema } from "../closing/contracts";
import { verifyClosingObservation } from "../closing/store";
import { compareAcquisitionFunding } from "./acquisition-funding";
import { authorizedDocumentWake, type DocumentWakeBinding } from "./document-wake";

const mediaType = "application/json";
const evidenceSchema = "finnor.acquisition-evidence.v1";
const revision = "normalized-acquisition-v1";
const scope = "acquisition-funding";
const envelope = z.object({
  schema: z.literal(evidenceSchema), profileId: z.string().min(1).max(160),
  profileDigest: z.string().regex(/^[a-f0-9]{64}$/), dealId: z.uuid(),
});
const agreementEnvelope = envelope.extend({ agreement: ClosingObservationSchema }).strict();
const amendedEnvelope = envelope.extend({
  amendment: ClosingObservationSchema, filing: z.unknown().optional(),
  funding: z.unknown().optional(), readiness: z.unknown().optional(),
}).strict();

function parseBytes({ version, bytes }: { version: DocumentVersion; bytes: Buffer }) {
  if (version.media_type !== mediaType || bytes.length > 65_536
      || createHash("sha256").update(bytes).digest("hex") !== version.byte_sha256) return null;
  try { return JSON.parse(bytes.toString("utf8")) as unknown; } catch { return null; }
}

export async function evaluateAcquisitionWake(ctx: TenantContext, binding: DocumentWakeBinding) {
  if (process.env.NODE_ENV === "production") return null;
  const source = await authorizedDocumentWake(ctx, binding);
  if (!source) return null;
  const { tenantId, principalId, documentId, versionId, previousVersionId, digest } = source;
  const cut = await withTenant(tenantId, async db => {
    const [{ decisionAt } = {}] = (await db.execute<{ decisionAt: string }>(sql`
      SELECT ${exactInstant(sql`clock_timestamp()`)} AS "decisionAt"
      FROM finnor_os.documents d
      JOIN finnor_os.document_version_heads h ON h.tenant_id=d.tenant_id AND h.document_id=d.id
        AND h.kind='current' AND h.head_key='default'
      JOIN finnor_os.document_versions v ON v.tenant_id=h.tenant_id AND v.document_id=h.document_id AND v.id=h.version_id
      WHERE d.tenant_id=${tenantId}::uuid AND d.id=${documentId}::uuid AND d.archived_at IS NULL
        AND d.created_by=${principalId} AND h.version_id=${versionId}::uuid AND v.media_type=${mediaType}
        AND v.parent_version_id=${previousVersionId}::uuid AND v.byte_sha256=${digest}
    `)).rows;
    const checkedAt = parseExactInstant(decisionAt);
    if (!checkedAt) return null;
    const original = await loadDocumentVersion(db, tenantId, documentId, previousVersionId);
    const revised = await loadDocumentVersion(db, tenantId, documentId, versionId);
    if (!original || !revised) return null;
    const prior = agreementEnvelope.safeParse(parseBytes(original));
    const next = amendedEnvelope.safeParse(parseBytes(revised));
    if (!prior.success || !next.success || prior.data.dealId !== next.data.dealId
        || prior.data.profileId !== next.data.profileId || prior.data.profileDigest !== next.data.profileDigest) return null;
    const { profileId, profileDigest, dealId, amendment, filing, funding, readiness } = next.data;
    const dealBinding = await db.execute(sql`
      SELECT 1 FROM finnor_os.work_entity_links WHERE tenant_id=${tenantId}::uuid AND work_id=${binding.workId}::uuid
        AND entity_type='pe_deal' AND entity_id=${dealId}::uuid
    `);
    if (!dealBinding.rows.length) return null;
    const [{ body } = {}] = (await db.execute<{ body: unknown }>(sql`
      SELECT body FROM finnor_os.pe_closing_profiles WHERE tenant_id=${tenantId}::uuid AND id=${profileId}
        AND environment='DEVELOPMENT' AND status='ACTIVE' AND digest=${profileDigest}
        AND valid_until > ${checkedAt}::timestamptz
    `)).rows;
    const parsed = ClosingProfileSchema.safeParse(body);
    if (!parsed.success || parsed.data.environment !== "DEVELOPMENT") return null;
    const profile = parsed.data;
    const { admission: _admission, ...profileBody } = profile;
    if (closingDigest(profileBody) !== profileDigest) return null;

    const observations = [prior.data.agreement, amendment, filing, funding, readiness].map(o => ClosingObservationSchema.safeParse(o));
    const ids = observations.flatMap(o => o.success ? [o.data.actorId] : []);
    const actors = await db.execute<{ id: string }>(sql`
      SELECT id FROM finnor_os.users WHERE tenant_id=${tenantId}::uuid AND status='active'
        AND id IN (${sql.join(ids.map(id => sql`${id}::uuid`), sql`, `)})
    `);
    const activeActors = new Set(actors.rows.map(row => row.id));
    function admit(index: number, requirementKey: string, kind: ClosingObservation["kind"]) {
      const input = observations[index];
      if (!input?.success) return null;
      const observation = input.data;
      if (observation.requirementKey !== requirementKey || observation.kind !== kind || observation.status !== "CONFIRMED"
          || observation.predicateDigest !== closingDigest(observation.claims) || !activeActors.has(observation.actorId)
          || observation.actorId === principalId
          || (kind === "PROFESSIONAL_CONDITION" && observation.professionalScope !== scope)) return null;
      try {
        verifyClosingObservation(observation, profile, {
          tenant_id: tenantId, transaction_id: dealId, spec_digest: profileDigest,
          approved_terms_revision: revision, spec: { environment: "DEVELOPMENT" },
        });
      } catch (error) {
        if (error instanceof ClosingError) return null;
        throw error;
      }
      return { actorId: observation.actorId,
        data: { ...observation.claims, source: { id: observation.factId, digest: observation.predicateDigest } } };
    }
    const legal = admit(0, "acquisition-agreement", "PROFESSIONAL_CONDITION");
    const partial = admit(1, "acquisition-amendment", "PROFESSIONAL_CONDITION");
    if (!legal || !partial) return null;
    const milestone = admit(2, "acquisition-filing", "OBSERVABLE_CONDITION");
    const cap = admit(3, "acquisition-funding", "FUNDING_AVAILABLE");
    const ready = admit(4, "acquisition-readiness", "PROFESSIONAL_CONDITION");
    const { incumbentCloseDate, ...agreement } = legal.data as Record<string, unknown>;
    if ((agreement.basis as { dealId?: unknown } | null)?.dealId !== dealId) return null;
    const result = compareAcquisitionFunding({
      agreement, amendment: partial.data, incumbentCloseDate, checkedOn: checkedAt.slice(0, 10),
      filing: milestone && milestone.actorId !== legal.actorId && milestone.actorId !== partial.actorId ? milestone.data : null,
      funding: cap?.data, readiness: ready?.data ?? null,
    });
    return { decisionAt: checkedAt, dealId, profileId, profileDigest, previousByteSha256: original.version.byte_sha256,
      ...result };
  }, principalId);
  if (!cut) return null;
  const auth = await evaluateAuthority(ctx, { operation: "query", capability: "query:pe_world_state", risk: "low",
    workId: binding.workId, resources: [{ type: "pe_deal", id: cut.dealId }] });
  if (auth.outcome !== "allowed" || auth.reasonCode !== "grant_allows") return null;
  const { digest: sourceByteSha256, ...provenance } = source;
  const record = { ...binding, ...provenance, ...cut, sourceByteSha256 };
  return { ...record, digest: sha256(record) };
}
