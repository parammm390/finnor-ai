// Real email via Resend (A3.T5) — Finnor-the-company's OWN outbound channel (win-back
// nudges, digests, alerts) on the finnorai.com domain. Distinct from email.ts's Gmail
// SMTP tool, which sends as the DEALER's own account to THEIR customers/vendors — this
// one is Finnor sending to a dealer/prospect. Pre-launch safety rail: with zero real
// dealers live yet, the recipient allowlist is enforced INSIDE this adapter (not just
// at whatever call site happens to use it, which a future caller could bypass) —
// anything outside *@finnorai.com or the configured owner address is a blocked,
// honestly-reported non-send, never silently dropped and never routed around.

import { IntegrationError } from "./errors";
import { randomUUID } from "node:crypto";
import { reserveBudget, releaseBudget } from "./provider-budget";
import { withCircuitBreaker } from "./provider-circuit-breaker";
import type { TenantCredentialContext } from "@finnor/security";

export type ResendCredentialContext = TenantCredentialContext<"resend">;

const RESEND_API_URL = "https://api.resend.com/emails";

// win-back safety: deliberately small and explicit, not "however many the planner
// wants" — matches the plan's own "volume caps consistent with win-back safety" ask.
// Read live (not cached at import time) so it's actually testable/tunable at runtime.
function dailyResendCap(): number {
  return Number(process.env.RESEND_DAILY_CAP ?? 50);
}

type FetchLike = typeof fetch;
let fetchOverride: FetchLike | null = null;
/** Tests inject a stub fetch here; production uses the real global fetch. Same
 *  pattern as email.ts's setEmailTransportForTesting. */
export function setResendFetchForTesting(f: FetchLike | null): void {
  fetchOverride = f;
}

/** *@finnorai.com (any internal address) or the one configured owner address —
 *  RESEND_ALLOWLIST_OWNER_EMAIL, never hardcoded into source (an owner's personal
 *  address is config, not code). Exported so callers can pre-check without spending a
 *  budget claim on a recipient that would be blocked anyway. */
export function isAllowlistedRecipient(to: string, context: ResendCredentialContext): boolean {
  const lower = to.trim().toLowerCase();
  if (lower.endsWith("@finnorai.com")) return true;
  const owner = context.credentials.allowlistOwnerEmail?.trim().toLowerCase();
  return Boolean(owner) && lower === owner;
}

export interface ResendSendInput {
  tenantId: string;
  to: string;
  subject: string;
  html: string;
}

export type ResendSendResult = { sent: true; messageId: string } | { sent: false; blocked: true; reason: string };

export async function sendResendEmail(input: ResendSendInput, context: ResendCredentialContext): Promise<ResendSendResult> {
  if (context.tenantId !== input.tenantId) throw new IntegrationError("resend", "Resend credential context tenant mismatch", false);
  if (!isAllowlistedRecipient(input.to, context)) {
    return {
      sent: false,
      blocked: true,
      reason: `recipient ${input.to} is not on the pre-launch allowlist (*@finnorai.com, or the configured owner address)`,
    };
  }

  const attempt = randomUUID();
  const budget = await reserveBudget(input.tenantId, "resend", "email", dailyResendCap(), 1, undefined, attempt);
  if (!budget.allowed) {
    return { sent: false, blocked: true, reason: `daily Resend send cap reached (${budget.used}/${budget.cap})` };
  }

  let entered = false;
  const messageId = await withCircuitBreaker(
    "resend",
    async () => {
      entered = true;
      const doFetch = fetchOverride ?? fetch;
      const res = await doFetch(RESEND_API_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${context.credentials.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ from: context.credentials.fromAddress, to: [input.to], subject: input.subject, html: input.html }),
      });
      if (!res.ok) {
        throw new IntegrationError("resend", `send failed (${res.status})`, res.status >= 500 || res.status === 429);
      }
      const json = (await res.json()) as { id?: string };
      return json.id ?? "sent";
    },
    { tenantId: input.tenantId },
  ).catch(async (error: unknown) => {
    // The breaker can refuse before the callback. Only that path proves
    // no handoff. A lost reply or failure after entry keeps the full debit.
    if (!entered) await releaseBudget(input.tenantId, "resend", "email", 1, budget.date, attempt);
    throw error;
  });

  return { sent: true, messageId };
}

/** Configured-state only, same posture as ghlIntegrationStatus() — no cheap
 *  authenticated no-op exists on Resend's API to actively probe, so this never
 *  fabricates a healthy/unhealthy verdict it can't actually back up. */
export function resendProviderStatus(context: ResendCredentialContext | null): { configured: boolean } {
  return { configured: Boolean(context) };
}
