import { z } from "zod";
import { PE_WORLD_ROOT_TYPES, PeDomainError } from "@finnor/private-equity/src/types";
import { DecisionSliceError } from "@finnor/private-equity/src/decision-slice/error";
import { readM1BodyChunk } from "@finnor/private-equity/src/decision-slice/budget";
import { IdentityAccessError } from "@finnor/security";
import { errorResponse } from "./auth";

export const RootSchema = z.object({
  entityType: z.enum(PE_WORLD_ROOT_TYPES),
  entityId: z.string().uuid(),
}).strict();

export const SearchBounds = z.object({
  query: z.string().trim().max(240).default(""),
  limit: z.number().int().min(1).max(100).optional(),
}).strict();

export function companyBrainResponse(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { "cache-control": "private, no-store" } });
}

export function companyBrainError(error: unknown): Response {
  if (error instanceof IdentityAccessError || error instanceof Error && error.name === "IdentityAccessError") {
    return companyBrainResponse({ error: "Permitted application context is unavailable", code: "PERMITTED_CONTEXT_UNAVAILABLE" }, 404);
  }
  if (error instanceof DecisionSliceError) {
    const status = {
      UNAVAILABLE: 404, STALE_INPUT: 409, CONFLICT: 409, CANCELLED: 409, LIMIT_EXCEEDED: 413,
      INVALID_REQUEST: 400, CONFIGURATION_REQUIRED: 503, CHECK_FAILED: 422,
    }[error.code];
    return companyBrainResponse({ error: error.message, code: error.code }, status);
  }

  if (error instanceof z.ZodError) return companyBrainResponse({ error: "Invalid Company Brain request", code: "INVALID_REQUEST", issues: error.issues.slice(0, 20) }, 400);
  if (error instanceof PeDomainError) {
    const status = /NOT_FOUND/.test(error.code) ? 404 : /LIMIT/.test(error.code) ? 413 : /INVALID|UNSUPPORTED/.test(error.code) ? 400 : 422;
    return companyBrainResponse({ error: error.message, code: error.code, details: error.details }, status);
  }
  return errorResponse(error);
}

export async function readCompanyBrainJson(req: Request): Promise<unknown> {
  const limit = 64 * 1024;
  const length = Number(req.headers.get("content-length") ?? 0);
  if (Number.isFinite(length) && length > limit) {
    await req.body?.cancel().catch(() => undefined);
    throw new PeDomainError("PE_BRAIN_LIMIT", "Company Brain request exceeds 64 KiB");
  }
  if (!req.body) throw new PeDomainError("PE_BRAIN_INVALID", "Company Brain request body must be JSON");
  const reader = req.body.getReader();
  const bytes = new Uint8Array(limit);
  let size = 0;
  try {
    while (true) {
      const chunk = await readM1BodyChunk(reader);
      if (chunk.done) break;
      if (chunk.value.byteLength > limit - size) {
        await reader.cancel().catch(() => undefined);
        throw new PeDomainError("PE_BRAIN_LIMIT", "Company Brain request exceeds 64 KiB");
      }
      bytes.set(chunk.value, size); size += chunk.value.byteLength;
    }
    return JSON.parse(new TextDecoder().decode(bytes.subarray(0, size)));
  } catch (error) {
    if (error instanceof PeDomainError || error instanceof DecisionSliceError) throw error;
    throw new PeDomainError("PE_BRAIN_INVALID", "Company Brain request body must be JSON");
  } finally { reader.releaseLock(); }
}
