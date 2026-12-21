import { sql } from "drizzle-orm";
import { z } from "zod";
import { withTenant, type Db } from "@finnor/db";
import { normalizeWebUrl, assertPublicWebHost } from "@finnor/tools/firecrawl";
import { CapabilityEngineError } from "@finnor/tools/capabilities/python-runner";
import type { CapabilityActor, CapabilityRun } from "./contracts";
import type { ProviderCheckpoint, ProviderStep } from "./provider-step";

const settings = z.object({
  enabled: z.literal(true), provider: z.literal("steel"),
  timeoutMs: z.number().int().min(10_000), maxSteps: z.number().int().positive(),
  maxOutputBytes: z.number().int().min(1024), maxProviderCredits: z.number().int().positive(),
});

export async function assertBrowserEnabled(db: Db, actor: CapabilityActor) {
  const row = await db.execute(sql`SELECT t.computer_config, p.requires_confirmation, p.policy
    FROM finnor_os.tenant_settings t LEFT JOIN LATERAL (
      SELECT requires_confirmation,policy FROM finnor_os.domain_policy_revisions
      WHERE tenant_id=t.tenant_id AND action_type='computer_task' AND effective_from<=clock_timestamp()
      ORDER BY effective_from DESC,version DESC LIMIT 1
    ) p ON true WHERE t.tenant_id=${actor.tenantId}::uuid FOR SHARE OF t`);
  const value = row.rows[0], config = settings.safeParse(value?.computer_config);
  if (!config.success) throw new CapabilityEngineError("PUBLIC_BROWSER_DISABLED");
  if (value?.requires_confirmation || Object.keys((value?.policy ?? {}) as object).length)
    throw new CapabilityEngineError("PUBLIC_BROWSER_REQUIRES_WORKSPACE_REVIEW");
  return config.data;
}

// A public read never infers permission to open customer systems or signed links.
const referenceSites = new Set(["example.com", "example.org", "example.net", "www.iana.org", "www.rfc-editor.org",
  "www.sec.gov", "www.federalreserve.gov", "www.bls.gov", "www.bea.gov", "www.bis.org", "www.ecb.europa.eu",
  "www.worldbank.org", "www.imf.org", "www.bankofengland.co.uk", "www.rbi.org.in", "www.gov.uk", "www.legislation.gov.uk",
  "www.w3.org", "developer.mozilla.org", "en.wikipedia.org", "www.investor.gov", "www.cbo.gov", "fred.stlouisfed.org"]);

export function publicReferenceUrl(input: string) {
  try {
    const url = normalizeWebUrl(input);
    if (url.protocol === "https:" && referenceSites.has(url.hostname) && !url.port &&
        !/[?#\\@]|%[0-9a-f]{2}/i.test(input) && !/\/(?:admin|login|logout|auth|account|sign-?in|subscribe)(?:\/|$)/i.test(url.pathname))
      return url;
  } catch { /* Invalid destinations fail before the worker reserves a session. */ }
  throw new CapabilityEngineError("PUBLIC_BROWSER_URL_DENIED");
}

export async function executePublicBrowser(actor: CapabilityActor, run: CapabilityRun, checkpoint: ProviderCheckpoint): Promise<ProviderStep> {
  if (run.request.kind !== "public_browser" || run.kind !== run.request.kind || run.tenantId !== actor.tenantId ||
      run.principalId !== actor.userId || run.sources.length || Object.keys(run.remoteState).length)
    throw new CapabilityEngineError("PUBLIC_BROWSER_BINDING_INVALID");
  const url = publicReferenceUrl(run.request.url);
  const apiKey = process.env.STEEL_API_KEY?.trim();
  if (!apiKey) throw new CapabilityEngineError("STEEL_NOT_CONFIGURED");
  await assertPublicWebHost(url);
  const { SteelProvider, PublicDocumentError } = await import("@finnor/computer/steel-provider");
  const client = new SteelProvider({ apiKey, projectId: process.env.STEEL_PROJECT_ID?.trim() });
  const config = await withTenant(actor.tenantId, db => assertBrowserEnabled(db, actor), actor.userId);
  const timeoutMs = Math.min(60_000, config.timeoutMs, Date.parse(run.deadlineAt) - Date.now() - 5_000);
  if (timeoutMs < 10_000) throw new CapabilityEngineError("PUBLIC_BROWSER_DEADLINE_EXCEEDED");
  const deadline = Date.now() + timeoutMs;
  await checkpoint({ provider: "steel", phase: "dispatching", timeoutMs }, "PROVIDER_DISPATCH");
  const session = await client.createSession({ tenantId: actor.tenantId, runId: run.id, mode: "READ_ONLY", auth: {},
    origins: { homeUrl: url.href, allowedOrigins: [url.origin], authOrigins: [] },
    limits: { timeoutMs, maxSteps: 1, maxProviderCredits: config.maxProviderCredits, maxScreenshots: 0, maxArtifacts: 0,
      maxUploadBytes: 0, maxDownloadBytes: 0, maxOutputBytes: config.maxOutputBytes } });
  let content, readFailure: CapabilityEngineError | undefined;
  try {
    await checkpoint({ provider: "steel", phase: "accepted", timeoutMs }, "PROVIDER_ACCEPTED");
    await checkpoint({ provider: "steel", phase: "observing", timeoutMs }, "PROVIDER_OBSERVED");
    try {
      content = await client.readPublicDocument(session, url, deadline);
    } catch (error) {
      readFailure = new CapabilityEngineError(error instanceof PublicDocumentError ? error.message : "STEEL_READ_FAILED");
    }
  } finally {
    try { await client.release(session); }
    catch { throw new CapabilityEngineError("STEEL_RELEASE_UNCONFIRMED"); }
  }
  await checkpoint({ provider: "steel", phase: "released" }, "PROVIDER_OBSERVED");
  if (!content) throw readFailure ?? new CapabilityEngineError("STEEL_READ_FAILED");
  if (Date.now() >= deadline) throw new CapabilityEngineError("PUBLIC_BROWSER_DEADLINE_EXCEEDED");
  const result = { schema: "finnor.public-browser.v1", url: url.href, ...content, released: true };
  if (Buffer.byteLength(JSON.stringify(result)) > config.maxOutputBytes) throw new CapabilityEngineError("PUBLIC_BROWSER_OUTPUT_TOO_LARGE");
  return { status: "complete", result };
}
