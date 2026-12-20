import { z } from "zod";
import { resolveCredentialContext } from "@finnor/security";
import { sendEmail } from "./email";
import { IntegrationError } from "./errors";
import { ParallelResearchClient } from "./parallel";
import { searchProvider } from "./tool-configuration";
import { exaSearch } from "./exa";
import { firecrawlScrape } from "./firecrawl";
import { placeVapiCall } from "./vapi-rest";
import { ToolRegistry, type ToolRuntimeContext } from "./registry";
import { ClosingBrokerRequestSchema, dispatchClosingProvider } from "../../governed-execution/src/closing-provider";
import { dispatchSourcingTestProvider, sourcingProviderInput, SOURCING_TEST_PROVIDER, SOURCING_TEST_TOOL } from "./sourcing-test-provider";
import { dispatchEligibilityTestProvider, eligibilityProviderInput, ELIGIBILITY_TEST_PROVIDER, ELIGIBILITY_TEST_TOOL } from "./eligibility-test-provider";

function actor(runtime: Readonly<ToolRuntimeContext> | undefined): string {
  return runtime?.actorId ?? "system:tool-runtime";
}

function purpose(runtime: Readonly<ToolRuntimeContext> | undefined, fallback: string): string {
  return runtime?.purpose?.trim() || fallback;
}

/**
 * Active Core tools only. Private Equity actions primarily mutate canonical
 * Postgres through their plug-in; generic communications and source retrieval use
 * these governed transports.
 */
export function registerBuiltinTools(registry: ToolRegistry): void {
  registry.register({
    name: ELIGIBILITY_TEST_TOOL,
    description: "Exercise the approved distribution in the disposable eligibility provider",
    integration: ELIGIBILITY_TEST_PROVIDER,
    execution: { effect: "consequential", retrySafety: "readback_required", idempotency: { mode: "readback" }, verification: "readback" },
    retryPolicy: { attempts: 1, baseDelayMs: 0, timeoutMs: 5000 },
    inputSchema: eligibilityProviderInput.extend({ tenantId: z.uuid() }),
    piiAllowlist: Object.keys(eligibilityProviderInput.shape),
    async run(input, runtime) {
      if (!runtime?.tenantId || !runtime.providerIntegrationId || !runtime.providerOperationAttemptId
          || runtime.businessEffectId !== input.effectId || runtime.businessEffectHash !== input.effectHash) {
        throw new IntegrationError(ELIGIBILITY_TEST_PROVIDER, "Exact eligibility provider attempt required", false, "auth", "definite_pre_dispatch");
      }
      return dispatchEligibilityTestProvider(runtime.tenantId, runtime.providerIntegrationId, eligibilityProviderInput.parse(input));
    },
  });
  registry.register({
    name: SOURCING_TEST_TOOL,
    description: "Submit the approved non-binding test indication to the disposable sourcing provider",
    integration: SOURCING_TEST_PROVIDER,
    execution: { effect: "consequential", retrySafety: "readback_required", idempotency: { mode: "readback" }, verification: "readback" },
    retryPolicy: { attempts: 1, baseDelayMs: 0, timeoutMs: 5000 },
    inputSchema: sourcingProviderInput.extend({ tenantId: z.uuid() }),
    piiAllowlist: Object.keys(sourcingProviderInput.shape),
    async run(input, runtime) {
      if (!runtime?.tenantId || !runtime.providerIntegrationId || !runtime.providerOperationAttemptId
          || runtime.businessEffectId !== input.effectId || runtime.businessEffectHash !== input.effectHash) {
        throw new IntegrationError(SOURCING_TEST_PROVIDER, "Exact sourcing provider attempt required", false, "auth", "definite_pre_dispatch");
      }
      return dispatchSourcingTestProvider(runtime.tenantId, runtime.providerIntegrationId, sourcingProviderInput.parse(input));
    },
  });
  registry.register({
    name: "execute_closing_provider_operation",
    description: "Dispatch one exact original-spec S6 closing operation through separately held provider credentials",
    integration: "finnor_closing_provider",
    execution: { effect: "consequential", retrySafety: "readback_required", idempotency: { mode: "readback", scope: "tenant-account/original-closing-effect" }, verification: "readback" },
    retryPolicy: { attempts: 1, baseDelayMs: 0, timeoutMs: 12000 },
    inputSchema: ClosingBrokerRequestSchema.omit({ providerOperationAttemptId: true }),
    piiAllowlist: ["tenantId", "programmeId", "nodeKey", "domainActionId", "businessEffectId", "businessEffectHash"],
    async run(input, runtime) {
      if (!runtime?.providerOperationAttemptId) throw new IntegrationError("finnor_closing_provider", "Original native provider attempt required", false, "auth", "definite_pre_dispatch");
      return dispatchClosingProvider(ClosingBrokerRequestSchema.parse({ ...input, providerOperationAttemptId: runtime.providerOperationAttemptId }));
    },
  });
  const discovery = searchProvider();
  registry.register({
    name: "web_search",
    description: "Real-time, read-only web search with citation metadata",
    integration: discovery ?? "unconfigured",
    ...(discovery === "parallel" ? { retryPolicy: { attempts: 1, baseDelayMs: 0, timeoutMs: 12_000 } } : {}),
    runtimeOnlyTenant: true,
    execution: { effect: "read_only", retrySafety: "repeatable", idempotency: { mode: "inherently_idempotent" }, verification: "none" },
    inputSchema: z.object({
      query: z.string().min(2).max(2_000),
      numResults: z.number().int().min(1).max(10).optional(),
    }).strict(),
    piiAllowlist: ["query", "numResults"],
    async run(input) {
      if (!discovery || searchProvider() !== discovery)
        throw new IntegrationError("web_search", "No approved search provider is configured", false, "config");
      if (discovery === "parallel") {
        const client = new ParallelResearchClient({ apiKey: process.env.PARALLEL_API_KEY ?? "" });
        return { results: await client.searchWeb(String(input.query), Number(input.numResults ?? 5)) };
      }
      return {
        results: await exaSearch({
          query: String(input.query),
          numResults: input.numResults ? Number(input.numResults) : 5,
        }),
      };
    },
  });

  registry.register({
    name: "firecrawl_scrape",
    description: "Read-only source retrieval with URL and terms controls",
    integration: "firecrawl",
    // A lost response may already have consumed a scrape credit.
    retryPolicy: { attempts: 1, baseDelayMs: 0, timeoutMs: 15_000 },
    runtimeOnlyTenant: true,
    execution: { effect: "read_only", retrySafety: "repeatable", idempotency: { mode: "inherently_idempotent" }, verification: "none" },
    inputSchema: z.object({
      url: z.string().url().max(2_048),
      maxChars: z.number().int().min(100).max(40_000).optional(),
      allowedDomains: z.array(z.string().min(1).max(253)).max(20).optional(),
      termsApproved: z.boolean().optional(),
      requireTermsApproval: z.boolean().optional(),
    }).strict(),
    piiAllowlist: ["url", "maxChars", "allowedDomains", "termsApproved", "requireTermsApproval"],
    async run(input) {
      return {
        result: await firecrawlScrape({
          url: String(input.url),
          maxChars: input.maxChars === undefined ? undefined : Number(input.maxChars),
          allowedDomains: Array.isArray(input.allowedDomains) ? input.allowedDomains.map(String) : undefined,
          termsApproved: input.termsApproved === true,
          requireTermsApproval: input.requireTermsApproval === true,
        }),
      };
    },
  });

  registry.register({
    name: "send_email",
    description: "Send email through an execution-resolved, governed identity",
    integration: "gmail",
    execution: { effect: "consequential", retrySafety: "readback_required", idempotency: { mode: "readback", scope: "tenant-integration/message" }, verification: "readback" },
    inputSchema: z.object({
      tenantId: z.string().uuid(),
      to: z.string().email(),
      subject: z.string().min(1).max(998),
      body: z.string().min(1).max(100_000),
    }).strict(),
    piiAllowlist: ["tenantId", "to", "subject", "body"],
    async run(input, runtime) {
      const tenantId = String(input.tenantId);
      const context = await resolveCredentialContext(
        tenantId,
        actor(runtime),
        "gmail",
        purpose(runtime, "send_email"),
        {
          channel: "email",
          ...(runtime?.communicationIdentityId
            ? { communicationIdentityId: runtime.communicationIdentityId }
            : {}),
        },
      );
      const result = await sendEmail({
        tenantId,
        to: String(input.to),
        subject: String(input.subject),
        body: String(input.body),
      }, context);
      return {
        sent: true,
        messageId: result.messageId,
        communicationIdentityId: context.access.communicationIdentityId,
      };
    },
  });

  registry.register({
    name: "send_sms_to_number",
    description: "Reserved Core SMS transport; unavailable until a non-retired provider adapter is configured",
    integration: "sms",
    execution: { effect: "consequential", retrySafety: "prohibited", idempotency: { mode: "none" }, verification: "none" },
    inputSchema: z.object({
      tenantId: z.string().uuid(),
      phoneNumber: z.string().min(7).max(40),
      message: z.string().min(1).max(5_000),
    }).strict(),
    piiAllowlist: ["tenantId", "phoneNumber", "message"],
    async run() {
      throw new IntegrationError(
        "sms",
        "No active Core SMS provider adapter is configured",
        false,
        "config",
        "definite_pre_dispatch",
      );
    },
  });

  registry.register({
    name: "vapi_place_call",
    description: "Place one governed employee or business-party call through Vapi",
    integration: "vapi",
    execution: { effect: "consequential", retrySafety: "readback_required", idempotency: { mode: "readback", scope: "tenant-integration/call" }, verification: "webhook_or_readback" },
    inputSchema: z.object({
      tenantId: z.string().uuid(),
      phoneNumber: z.string().min(7).max(40),
      instructions: z.string().min(1).max(5_000),
      purpose: z.string().min(1).max(200).optional(),
      assistantId: z.string().min(1).max(500).optional(),
      domainActionId: z.string().uuid().optional(),
    }).strict(),
    piiAllowlist: ["tenantId", "phoneNumber", "instructions", "purpose", "assistantId", "domainActionId"],
    async run(input, runtime) {
      const tenantId = String(input.tenantId);
      const context = await resolveCredentialContext(
        tenantId,
        actor(runtime),
        "vapi",
        purpose(runtime, "vapi_place_call"),
        {
          channel: "voice",
          ...(runtime?.communicationIdentityId
            ? { communicationIdentityId: runtime.communicationIdentityId }
            : {}),
        },
      );
      const result = await placeVapiCall({
        tenantId,
        destinationNumber: String(input.phoneNumber),
        firstMessage: String(input.instructions),
        metadata: {
          direction: "outbound",
          purpose: String(input.purpose ?? "business_communication"),
          ...(input.domainActionId ? { domainActionId: String(input.domainActionId) } : {}),
        },
        assistantId: input.assistantId ? String(input.assistantId) : undefined,
      }, context);
      if (!result.ok) throw new IntegrationError(
        "vapi",
        result.error ?? "Vapi call failed",
        result.errorKind === "retryable",
        result.errorKind,
      );
      return {
        ...result.output,
        live: true,
        communicationIdentityId: context.access.communicationIdentityId,
      };
    },
  });

}
