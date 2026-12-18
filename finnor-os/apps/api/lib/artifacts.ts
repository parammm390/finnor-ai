import { withTenant } from "@finnor/db";
import { sql } from "drizzle-orm";
import { ArtifactError, type ArtifactActor } from "@finnor/artifacts";
import { canReadCitedEntryCalculationDocument } from "../../../packages/private-equity/src/cited-entry-underwriting";
import { canReadGeneratedCommitteeMemo } from "../../../packages/private-equity/src/ic-memo-access";
import { requireRetentionAccess } from "../../../packages/private-equity/src/document-financial-review";
import { MicrosoftGraphError } from "@finnor/provider-microsoft365";
import { ProviderAuthError } from "@finnor/security";
import type { TenantContext } from "@finnor/shared-types";
import { errorResponse } from "./auth";

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function artifactActor(ctx: TenantContext): ArtifactActor {
  return {
    tenantId: ctx.tenantId,
    userId: ctx.userId,
    role: ctx.role,
    employeeId: ctx.employeeId,
    correlationId: ctx.correlationId,
  };
}

export async function requireReadableArtifact(ctx: TenantContext, documentId: string) {
  const readContext = {
    auth: ctx,
    provenance: { sourceSystem: "api:document-read", createdBy: ctx.userId },
  };
  if (!await canReadGeneratedCommitteeMemo(readContext, documentId)
    || !await canReadCitedEntryCalculationDocument(readContext, documentId)) throw new ArtifactError("DOCUMENT_NOT_FOUND");
  return requireRetentionAccess(readContext, documentId);
}

// Re-read local authority at the delivery boundary. One signed request counts
// once at ingress. A suspended or remapped employee cannot finish a slow read.
export async function canDeliverArtifact(ctx: TenantContext, id: string) {
  if (ctx.deliverySession && Date.parse(ctx.deliverySession.expiresAt) <= Date.now()) return false;
  await requireReadableArtifact(ctx, id);
  const session = ctx.deliverySession;
  return withTenant(ctx.tenantId, async db => {
    const result = await db.execute(sql`
      SELECT 1 FROM finnor_os.documents d
      JOIN finnor_os.users u ON u.tenant_id=d.tenant_id AND u.id=${ctx.userId}::uuid
      LEFT JOIN finnor_os.authority_states s ON s.tenant_id=u.tenant_id
      WHERE d.tenant_id=${ctx.tenantId}::uuid AND d.id=${id}::uuid AND d.archived_at IS NULL
      AND u.status='active' AND u.role=${ctx.role}
      AND (${ctx.authorityRevision ?? null}::integer IS NULL OR coalesce(s.revision,1)=${ctx.authorityRevision ?? null}::integer)
      AND NOT EXISTS (
        SELECT 1 FROM finnor_os.auth_delivery_sessions a
        WHERE a.tenant_id=d.tenant_id AND a.session_id=${session?.sessionId ?? null}::uuid
          AND (a.revoked_at IS NOT NULL OR a.principal_id<>u.id OR a.subject IS DISTINCT FROM ${session?.subject ?? null})
      )`);
    return result.rows.length === 1;
  }, ctx.employeeId ?? ctx.userId);
}

export async function boundedJson(req: Request, maxBytes = 1_048_576): Promise<Record<string, unknown>> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw new ArtifactError("REQUEST_TOO_LARGE");
  const text = await req.text();
  if (Buffer.byteLength(text) > maxBytes) throw new ArtifactError("REQUEST_TOO_LARGE");
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new ArtifactError("INVALID_JSON"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new ArtifactError("INVALID_JSON_OBJECT");
  return parsed as Record<string, unknown>;
}

export function artifactErrorResponse(error: unknown): Response {
  if (error instanceof Error && error.message === "DOCUMENT_VERSION_CONTENT_MISSING") {
    return Response.json({
      error: "The recorded document version has no stored content. Its exact version metadata remains available, but content inspection and editing are unavailable.",
      code: "DOCUMENT_VERSION_CONTENT_MISSING",
      retryable: false,
    }, { status: 424, headers: { "cache-control": "no-store" } });
  }
  if (error instanceof Error && error.message === "DOCUMENT_VERSION_CONTENT_BACKEND_UNAVAILABLE") {
    return Response.json({
      error: "The recorded document version uses a content backend that is currently unavailable.",
      code: "DOCUMENT_VERSION_CONTENT_BACKEND_UNAVAILABLE",
      retryable: false,
    }, { status: 424, headers: { "cache-control": "no-store" } });
  }
  if (error instanceof ArtifactError) {
    const status = /TOO_LARGE|_LIMIT|PAGE_LIMIT/.test(error.code)
      ? 413
      : /NOT_FOUND|MISSING/.test(error.code) ? 404
        : /STALE|CONFLICT|MISMATCH|AMBIGUOUS|OVERLAP/.test(error.code) ? 409
          : /DENIED|APPROVAL_REQUIRED|UNAUTHORIZED/.test(error.code) ? 403 : 400;
    return Response.json({ error: error.message, code: error.code }, { status, headers: { "cache-control": "no-store" } });
  }
  if (error instanceof ProviderAuthError) {
    return Response.json({ error: error.message, code: error.code }, { status: error.code === "blocked_auth" ? 401 : 403, headers: { "cache-control": "no-store" } });
  }
  if (error instanceof MicrosoftGraphError) {
    const status = error.kind === "conflict" ? 409 : error.kind === "not_found" ? 404 : error.kind === "auth" ? 401 : error.kind === "permission" ? 403 : error.kind === "throttled" ? 429 : 502;
    return Response.json({ error: error.message, code: `microsoft_${error.kind}`, retryable: error.retryable }, {
      status,
      headers: { "cache-control": "no-store", ...(error.retryAfterMs ? { "retry-after": String(Math.ceil(error.retryAfterMs / 1_000)) } : {}) },
    });
  }
  return errorResponse(error);
}

export function requiredUuid(value: unknown, code = "INVALID_ID"): string {
  if (typeof value !== "string" || !UUID.test(value)) throw new ArtifactError(code);
  return value;
}

export function requiredString(value: unknown, code: string, max = 10_000): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new ArtifactError(code);
  return value;
}
