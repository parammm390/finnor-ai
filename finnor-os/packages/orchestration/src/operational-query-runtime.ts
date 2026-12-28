import { resolveTenantVertical } from "@finnor/db";
import {
  executePrivateEquityOperationalQuery,
  isPrivateEquityOperationalQuery,
} from "@finnor/private-equity/src/operational-queries";
import { executeHarnessProgramQuery } from "@finnor/private-equity/src/program-synthesis/operational-query";
import { executeEconomicProgrammeQuery } from "@finnor/private-equity/src/program-synthesis/economic-query";
import { executeOrganizationTransformationQuery } from "@finnor/private-equity/src/organization-transformation/operational-query";
import {executeConfidentialComputationQuery} from "@finnor/private-equity/src/confidential-computation/operational-query";
import {executeExecutionProofQuery} from "@finnor/private-equity/src/project-z/z4-execution-proof/operational-query";
import { executeEconomicReadQuery } from "@finnor/private-equity/src/economic-reads/operational-query";
import {
  executeOperationalQuery as executeCoreOperationalQuery,
  type OperationalQueryOptions,
} from "@finnor/read-models";
import {
  PRIVATE_EQUITY_VERTICAL,
  PRIVATE_EQUITY_OPERATIONAL_QUERY_INTENTS,
  PROGRAM_OPERATIONAL_QUERY_INTENTS,
  CONFIDENTIAL_OPERATIONAL_QUERY_INTENTS,
  EXECUTION_PROOF_OPERATIONAL_QUERY_INTENTS,
  ORGANIZATION_OPERATIONAL_QUERY_INTENTS,
  ECONOMIC_READ_QUERY_INTENTS,
  assertExecutableVertical,
  type CanonicalOperationalQueryRequest,
  type CanonicalOperationalQueryIntent,
  type OperationalQueryResultFor,
} from "@finnor/shared-types";

export const CORE_OPERATIONAL_QUERY_INTENTS = [
  "work_list", "attention_queue", "agent_activity", "workforce_status", "company_context", "party_lookup", "party_context", "team_roster",
] as const;

const CORE = new Set<string>(CORE_OPERATIONAL_QUERY_INTENTS);
const PE = new Set<string>(PRIVATE_EQUITY_OPERATIONAL_QUERY_INTENTS);

export function operationalQueryIntentsForVertical(verticalKey: string): CanonicalOperationalQueryIntent[] {
  assertExecutableVertical(verticalKey);
  return [
    ...CORE_OPERATIONAL_QUERY_INTENTS,
    ...(verticalKey === PRIVATE_EQUITY_VERTICAL ? ["reviewed_analysis_v1" as const,...PRIVATE_EQUITY_OPERATIONAL_QUERY_INTENTS,...PROGRAM_OPERATIONAL_QUERY_INTENTS,...CONFIDENTIAL_OPERATIONAL_QUERY_INTENTS,...EXECUTION_PROOF_OPERATIONAL_QUERY_INTENTS,...ORGANIZATION_OPERATIONAL_QUERY_INTENTS,...ECONOMIC_READ_QUERY_INTENTS] : []),
  ];
}

/** One tenant-aware dispatcher for the existing Operational Query Plane. It
 * reveals no cross-vertical entity existence: an unavailable intent is rejected
 * before its package-specific reader runs. */
export async function executeTenantOperationalQuery<T extends CanonicalOperationalQueryRequest>(
  tenantId: string,
  request: T,
  options: OperationalQueryOptions = {},
): Promise<OperationalQueryResultFor<T>> {
  const vertical = await resolveTenantVertical(tenantId);
  const allowed = operationalQueryIntentsForVertical(vertical.verticalKey);
  if (!allowed.includes(request.intent)) throw new Error("Operational query intent is unavailable for this tenant vertical");
  if (request.intent === "reviewed_analysis_v1") {
    const { readAnalysis } = await import("./capabilities/analysis-runtime");
    return readAnalysis(tenantId, request, options) as Promise<OperationalQueryResultFor<T>>;
  }
  if (request.intent === "company_revenue" || request.intent === "stock_quote") return executeEconomicReadQuery(tenantId, request, options) as Promise<OperationalQueryResultFor<T>>;
  if (request.intent === "harness_program_v1") return executeHarnessProgramQuery(tenantId, request, options) as Promise<OperationalQueryResultFor<T>>;
  if (request.intent === "economic_programme_v1") return executeEconomicProgrammeQuery(tenantId, request, options) as Promise<OperationalQueryResultFor<T>>;
  if (request.intent === "organization_transformation_v1") return executeOrganizationTransformationQuery(tenantId, request, options) as Promise<OperationalQueryResultFor<T>>;
  if(request.intent==="confidential_economic_computation_v1")return executeConfidentialComputationQuery(tenantId,request,options) as Promise<OperationalQueryResultFor<T>>;
  if(request.intent==="execution_proof_capsule_v1")return executeExecutionProofQuery(tenantId,request,options) as Promise<OperationalQueryResultFor<T>>;
  if (PE.has(request.intent)) {
    if (!isPrivateEquityOperationalQuery(request)) throw new Error("Invalid private-equity query contract");
    return executePrivateEquityOperationalQuery(tenantId, request, options) as Promise<OperationalQueryResultFor<T>>;
  }
  if (!CORE.has(request.intent)) throw new Error("Unsupported operational query intent");
  return executeCoreOperationalQuery(tenantId, request, { ...options, verticalKey: vertical.verticalKey }) as Promise<OperationalQueryResultFor<T>>;
}
