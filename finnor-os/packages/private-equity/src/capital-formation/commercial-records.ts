import { createPublicKey, verify } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { evaluateAuthorityTx } from "@finnor/authority";
import { withTenantTransaction } from "@finnor/db";
import { semanticHash } from "@finnor/ooxml";
import { assertDeliverySessionTx } from "@finnor/security";
import { FinancialSemanticsSchema, type TenantContext } from "@finnor/shared-types";
import type { CoverageReaders } from "../financial-evidence";

export const metrics = ["grossDebt", "nettedCash", "baseEbitda", "supportedAdditions", "eligibleCharges"] as const;
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const tick = z.int().positive();
const documents = z.array(z.strictObject({ documentId: z.uuid(), versionId: z.uuid(), sha256: digest })).min(1).max(6);
const term = z.strictObject({ cut: z.string().regex(/^sha256:[0-9a-f]{64}$/), mandateRevision: tick,
  ref: z.string().min(1).max(200).refine(s => s.trim() === s && !!s),
  disposition: z.enum(["binding", "withdrawn", "refused"]) });
const statement = z.strictObject({
  schema: z.literal("commercial-financing.v1"), keyId: z.uuid(), tenantId: z.uuid(), principalId: z.uuid(),
  workId: z.uuid(), evidenceWorkId: z.uuid(), entityId: z.uuid(), rightsRevision: tick, revision: tick.max(2147483647),
  effectiveAt: tick, expires: tick,
  source: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("custodian"), documents, use: z.literal("diligence") }),
    z.strictObject({ kind: z.literal("register"), documents, use: z.literal("diligence"), asOf: tick,
      questions: z.array(z.strictObject({ metric: z.string().min(1).max(120), basis: FinancialSemanticsSchema,
        occurrences: z.array(z.string().min(1).max(256)).max(600), complete: z.boolean() })).min(1).max(64) }),
    z.strictObject({ kind: z.literal("mandate"), mandate: z.record(z.string(), z.unknown()), reviewedDigest: digest,
      bases: z.record(z.enum(metrics), FinancialSemanticsSchema) }),
    term.extend({ kind: z.literal("seller") }), term.extend({ kind: z.literal("lender") }),
  ]),
});
export const commercialEnvelope = z.strictObject({ statement, signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/) });
type Envelope = z.infer<typeof commercialEnvelope>;
type Statement = Envelope["statement"];
type Kind = Statement["source"]["kind"];
type Key = { owner_id: string; public_key: Buffer; valid_from: Date; valid_until: Date };
type Row = Key & { envelope: unknown; pins: unknown; revision: number; key_id: string; work_id: string;
  evidence_work_id: string; entity_id: string };

function valid(ctx: TenantContext, e: Envelope, key: Key | undefined) {
  const s = e.statement;
  if (!key || s.tenantId !== ctx.tenantId || s.principalId !== ctx.employeeId || ctx.employeeId !== ctx.userId
      || ctx.authorityRevision !== s.rightsRevision || s.workId === s.evidenceWorkId
      || s.effectiveAt < key.valid_from.getTime() || s.expires > key.valid_until.getTime()
      || s.effectiveAt > Date.now() || Date.now() >= s.expires) return false;
  const publicKey = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: key.public_key.toString("base64url") } });
  return verify(null, Buffer.from(semanticHash(s)), publicKey, Buffer.from(e.signature, "base64url"));
}

async function signer(client: PoolClient, ctx: TenantContext, e: Envelope) {
  const s = e.statement;
  const key = (await client.query<Key>(`
    SELECT k.* FROM finnor_os.commercial_signers k
     WHERE tenant_id=$1 AND key_id=$2 AND principal_id=$3 AND work_id=$4 AND evidence_work_id=$5 AND entity_id=$6
       AND kind=$7 AND NOT EXISTS (SELECT 1 FROM finnor_os.commercial_revocations v
         WHERE v.tenant_id=k.tenant_id AND v.key_id=k.key_id)`,
    [ctx.tenantId, s.keyId, ctx.employeeId, s.workId, s.evidenceWorkId, s.entityId, s.source.kind])).rows[0];
  return valid(ctx, e, key);
}

export async function entitledToRecord(ctx: TenantContext, workId: string, e: Envelope) {
  const s = e.statement;
  const coverage = s.source.kind === "custodian" || s.source.kind === "register";
  if (!ctx.deliverySession || ctx.role !== "owner" || workId !== (coverage ? s.evidenceWorkId : s.workId)) return false;
  return withTenantTransaction(ctx.tenantId, { userId: ctx.userId, readOnly: true }, (_, client) => signer(client, ctx, e));
}

// Always select the head before checking revocation, scope or expiry. A
// withdrawn or unusable replacement cannot resurrect an older agreement.
export async function commercialHead(ctx: TenantContext, workId: string | undefined, kind: Kind, evidenceWorkId?: string) {
  if (!workId && !evidenceWorkId) return null;
  return withTenantTransaction(ctx.tenantId, { userId: ctx.userId, readOnly: true }, async (_, client) => {
    const rows = (await client.query<Row>(`
      WITH matters AS (
        SELECT DISTINCT work_id FROM finnor_os.commercial_signers
        WHERE tenant_id=$1 AND ($3::uuid IS NULL OR work_id=$3)
          AND principal_id=$4 AND ($5::uuid IS NULL OR evidence_work_id=$5) LIMIT 2
      )
      SELECT h.*,k.owner_id,k.public_key,k.valid_from,k.valid_until,k.entity_id,k.evidence_work_id
      FROM matters m CROSS JOIN LATERAL (
        SELECT r.* FROM finnor_os.commercial_records r
        WHERE r.tenant_id=$1 AND r.kind=$2 AND r.work_id=m.work_id ORDER BY r.revision DESC LIMIT 1
      ) h JOIN finnor_os.commercial_signers k ON k.tenant_id=h.tenant_id AND k.key_id=h.key_id
      WHERE (SELECT count(*) FROM matters)=1 AND k.principal_id=$4 AND ($5::uuid IS NULL OR k.evidence_work_id=$5)
        AND NOT EXISTS (SELECT 1 FROM finnor_os.commercial_revocations v WHERE v.tenant_id=k.tenant_id AND v.key_id=k.key_id)
      LIMIT 2`, [ctx.tenantId, kind, workId ?? null, ctx.employeeId, evidenceWorkId ?? null])).rows;
    const row = rows[0];
    if (!row || rows.length !== 1) return null;
    const parsed = commercialEnvelope.safeParse(row.envelope);
    if (!parsed.success || !valid(ctx, parsed.data, row)) return null;
    const s = parsed.data.statement;
    if (row.key_id !== s.keyId || row.work_id !== s.workId || row.revision !== s.revision || s.source.kind !== kind
        || row.entity_id !== s.entityId || row.evidence_work_id !== s.evidenceWorkId) return null;
    return { ...s, owner: row.owner_id, pins: row.pins, digest: semanticHash(s) };
  });
}

type WriteCut = {
  workInputId: string; planRevisionId: string; latestExclusive: string;
  carriesPrior: (previous: unknown) => boolean;
};

export async function appendCommercialRecord(ctx: TenantContext, workId: string, e: Envelope, pins: unknown,
    cut: WriteCut, signal: AbortSignal) {
  const s = e.statement, kind = s.source.kind;
  const session = ctx.deliverySession;
  if (!session || !await entitledToRecord(ctx, workId, e)) return false;
  return withTenantTransaction(ctx.tenantId, { userId: ctx.userId }, async (_, client) => {
    await assertDeliverySessionTx(ctx, client, true);
    const authority = await evaluateAuthorityTx(ctx, { operation: "durable_operation",
      capability: "private_equity:record_commercial_financing", risk: "high", workId,
      resources: [{ type: "work", id: s.workId }, { type: "work", id: s.evidenceWorkId },
        { type: "external_organization", id: s.entityId }] }, client);
    if (authority.outcome !== "allowed" || authority.reasonCode !== "grant_allows"
        || authority.employeeId !== s.principalId || authority.authorityRevision !== s.rightsRevision) return false;
    const ids = [s.tenantId, s.workId, kind];
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ["commercial:" + s.workId]);
    const head = (await client.query<{ revision: number; envelope: unknown; pins: unknown }>(`
      SELECT revision,envelope,pins FROM finnor_os.commercial_records
       WHERE tenant_id=$1 AND work_id=$2 AND kind=$3 ORDER BY revision DESC LIMIT 1`, ids)).rows[0];
    if (!await signer(client, ctx, e)) return false;
    if (head?.revision === s.revision) return semanticHash(head.envelope) === semanticHash(e)
      && semanticHash(head.pins) === semanticHash(pins);
    if (s.revision !== (head?.revision ?? 0) + 1) return false;
    if (kind === "mandate" && head && !cut.carriesPrior(head.envelope)) return false;
    if (s.source.kind === "seller" || s.source.kind === "lender") {
      const mandate = await client.query(`SELECT revision FROM finnor_os.commercial_records
        WHERE tenant_id=$1 AND work_id=$2 AND kind='mandate' ORDER BY revision DESC LIMIT 1`, [s.tenantId,s.workId]);
      if (mandate.rows[0]?.revision !== s.source.mandateRevision) return false;
    }
    signal.throwIfAborted();
    const result = await client.query(`
      INSERT INTO finnor_os.commercial_records(tenant_id,work_id,kind,key_id,revision,envelope,pins,authority_decision_id)
      SELECT $1,$2,$3,$4,$5,$6,$7,$8
      FROM finnor_os.works w JOIN finnor_os.works evidence ON evidence.tenant_id=w.tenant_id AND evidence.id=$9
      JOIN finnor_os.users u ON u.tenant_id=w.tenant_id AND u.id=$10 AND u.status='active' AND u.role='owner'
      WHERE w.tenant_id=$1 AND w.id=$2 AND coalesce(w.current_owner_id,w.created_by)=u.id
        AND evidence.created_by=u.id AND evidence.status='completed'
        AND w.status NOT IN ('completed','failed','cancelled')
        AND clock_timestamp()<to_timestamp($11::double precision/1000)
        AND NOT EXISTS (SELECT 1 FROM finnor_os.commercial_revocations v WHERE v.tenant_id=w.tenant_id AND v.key_id=$4)
        AND finnor_os.current_work_input_id(w.tenant_id,w.id)=$12
        AND EXISTS (SELECT 1 FROM finnor_os.work_plan_revisions p
          WHERE p.tenant_id=w.tenant_id AND p.work_id=w.id AND p.status='active' AND p.id=$13 AND p.work_input_id=$12)`,
      [...ids, s.keyId, s.revision, e, pins, authority.id, s.evidenceWorkId, s.principalId,
        Math.min(s.expires, Date.parse(session.expiresAt), Date.parse(cut.latestExclusive)), cut.workInputId, cut.planRevisionId]);
    signal.throwIfAborted();
    return result.rowCount === 1;
  });
}

export function coverageForWork(ctx: TenantContext, workId?: string): CoverageReaders {
  return coverageReader(ctx, workId, false);
}

// Used only for the simultaneous questions in one pass of a signed review.
// Each pass revalidates both signers and each question still matches its own basis.
export function coverageForBatch(ctx: TenantContext, workId: string): CoverageReaders {
  return coverageReader(ctx, workId, true);
}
function coverageReader(ctx: TenantContext, workId: string | undefined, batch: boolean): CoverageReaders {
  const pending = new Map<string, ReturnType<typeof commercialHead>>();
  function lookup(kind:"custodian"|"register", evidenceId:string) {
    const key = JSON.stringify([kind, evidenceId]);
    const request = pending.get(key) ?? commercialHead(ctx, workId, kind, evidenceId);
    if (batch) pending.set(key, request);
    return request;
  }
  const matches = (s: Statement, scope: Parameters<CoverageReaders["authenticate"]>[0]) =>
    scope.tenantId === s.tenantId && scope.principalId === s.principalId && scope.rightsRevision === s.rightsRevision
      && scope.root.entityType === "external_organization" && scope.root.entityId === s.entityId
      && scope.use === "diligence" && scope.workId === s.evidenceWorkId;
  return {
    async authenticate(scope) {
      const row = await lookup("custodian", scope.workId);
      if (!row || row.source.kind !== "custodian" || !matches(row, scope)) return null;
      return { issuer: row.owner, scope: semanticHash(scope), expires: row.expires, documents: row.source.documents };
    },
    async enumerate(scope) {
      const row = await lookup("register", scope.workId);
      if (!row || row.source.kind !== "register" || !matches(row, scope) || row.source.asOf > row.effectiveAt) return null;
      const entries = row.source.questions.filter(q => q.metric === scope.question.metric
        && semanticHash(q.basis) === semanticHash(scope.question.basis));
      const q = entries[0];
      if (!q || entries.length !== 1) return null;
      return { owner: row.owner, scope: semanticHash(scope), revision: row.digest, asOf: row.source.asOf,
        expires: row.expires, documents: row.source.documents, occurrences: q.occurrences, complete: q.complete };
    },
  };
}
