import { randomUUID } from "node:crypto";
import { recordBusinessEvent, recordBusinessEvents, type RecordEventParams } from "@finnor/data-platform";
import {
  UNDERWRITING_ENGINE_VERSION,
  UnderwritingError,
  analyzeScenarioInteractions,
  applyScenario,
  affectedNodes,
  buildBranchParentBasis,
  buildBranchParentRef,
  canonicalSerialize,
  classifyInputChanges,
  compileUnderwritingModel,
  cmp,
  decimal,
  diffModels,
  diffRuns,
  executeUnderwritingBranchIncremental,
  executeUnderwritingModel,
  explainOutput,
  fail,
  inputSnapshotHash,
  prepareSensitivitySweep,
  scenarioHash,
  sealInputSnapshot,
  runResultHash,
  semanticHash,
  type BranchExecutionProof,
  type BranchParentBasis,
  type BranchParentRef,
  type CommitteeEbitdaSelection,
  type CompiledUnderwritingModel,
  type EvaluatedSensitivityCell,
  type InputNode,
  type InputProvenanceRef,
  type InputTruthStatus,
  type ModelDiff,
  type ModelValue,
  type ResolvedInput,
  type ScenarioInteractionAnalysis,
  type ScenarioOverride,
  type SensitivityDefinition,
  type TruthClass,
  type UnderwritingInputSnapshot,
  type UnderwritingModelIR,
  type UnderwritingRunResult,
  type UnderwritingScenario,
} from "@finnor/underwriting";
import { PeDomainError, type PeMutationContext } from "./types";
import type { IcWorkspaceReadModel } from "./ic-types";
import { assertPeText, assertPeUuid, peProvenance, peTransaction, type PeClient } from "./repository";
import { recordUnderwritingMetric } from "./underwriting-telemetry";
import {resolveEvidenceUnderwritingInputs,assertEvidenceSnapshotCurrent,assertCommitteeFinancialSourceCurrent,type EvidenceUnderwritingBinding} from './evidence-execution/consumer';
import {resolvePrimaryUnderwritingInputs,bindPrimaryConsumerDependencies} from './primary-diligence/consumer';
import {resolveConfidentialUnderwritingInputs,hasConfidentialSnapshot,sealConfidentialRunResult,refuseUnadmittedConfidentialSink} from './confidential-computation/consumer';
import type {ConfidentialOutputBinding} from './confidential-computation/contracts';
import { documentSourceLocation, type PrimaryFindingBinding } from "@finnor/shared-types";
import { reviewFinancialDocuments } from "./document-financial-review";
import {
  boundUnderwritingCells,
  observedUnderwritingCell,
  type UnderwritingWorkbookIr,
} from "./underwriting-artifact-values";

interface ModelRow {
  id: string;
  tenant_id: string;
  investment_case_id: string;
  model_key: string;
  name: string;
  created_by: string;
  created_at: Date;
}

interface ModelVersionRow {
  id: string;
  tenant_id: string;
  investment_case_id: string;
  model_id: string;
  version_key: string;
  semantic_hash: string;
  model_definition: UnderwritingModelIR;
  created_at: Date;
}

interface InputBindingRow {
  input_node_id: string;
  source_kind: "p1_assumption" | "evidence_version" | "artifact_anchor" | "explicit" | "model_parameter";
  assumption_id: string | null;
  evidence_version_id: string | null;
  document_id: string | null;
  document_version_id: string | null;
  anchor_id: string | null;
  anchor_hash: string | null;
  value_path: string | null;
  value_selector: string | null;
  stale_after_days: number | null;
}

export interface ExplicitUnderwritingInput {
  value: ModelValue | null;
  truthClass: TruthClass;
  status?: InputTruthStatus;
  provenance?: readonly InputProvenanceRef[];
  reason?: string;
}

export interface CreateUnderwritingRunInput {
  investmentCaseId: string;
  modelVersionId: string;
  worldAt: string;
  idempotencyKey: string;
  scenarioId?: string;
  baseRunId?: string;
  workId?: string;
  explicitInputs?: Readonly<Record<string, ExplicitUnderwritingInput>>;
  evidenceDerivationInputs?: Readonly<Record<string,EvidenceUnderwritingBinding>>;
  primaryFindingInputs?: Readonly<Record<string,PrimaryFindingBinding>>;
  confidentialInputs?: Readonly<Record<string,ConfidentialOutputBinding>>;
}

function asIso(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) fail("INVALID_PERIOD", "Timestamp is invalid", { value: String(value) });
  return date.toISOString();
}

function normalizedWorldAt(value: string): string {
  if (typeof value !== "string" || value.length > 80) fail("INVALID_PERIOD", "worldAt must be a bounded ISO timestamp");
  return asIso(value);
}

function createdBy(ctx: PeMutationContext): string {
  return peProvenance(ctx).createdBy;
}

function recordShape(row: Record<string, unknown>): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) output[key.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase())] = value;
  return output;
}

interface StoredRunIntegrity {
  id: string;
  input_hash: string;
  input_snapshot: UnderwritingInputSnapshot;
  result_hash: string;
  result: UnderwritingRunResult;
}

async function assertStoredRunIntegrity(tenantId: string, run: StoredRunIntegrity,ctx:PeMutationContext,client:PeClient): Promise<void> {
  const inputHash = inputSnapshotHash(run.input_snapshot);
  const resultHash = runResultHash(run.result);
  if (run.input_snapshot.semanticHash !== run.input_hash || inputHash !== run.input_hash) {
    recordUnderwritingMetric({ tenantId, runId: run.id }, "underwriting_result_hash_mismatches", 1, "count");
    fail("INPUT_SEMANTIC_HASH_MISMATCH", "Stored Run InputSnapshot failed immutable semantic-hash verification", { runId: run.id });
  }
  if (run.result.resultSemanticHash !== run.result_hash || resultHash !== run.result_hash) {
    recordUnderwritingMetric({ tenantId, runId: run.id }, "underwriting_result_hash_mismatches", 1, "count");
    fail("RESULT_SEMANTIC_HASH_MISMATCH", "Stored Run result failed immutable semantic-hash verification", { runId: run.id });
  }
  await assertEvidenceSnapshotCurrent(ctx,run.input_snapshot,client);
}

async function loadModelVersion(client: PeClient, tenantId: string, modelVersionId: string): Promise<{ row: ModelVersionRow; compiled: CompiledUnderwritingModel }> {
  const result = await client.query<ModelVersionRow>(
    `SELECT id::text,tenant_id::text,investment_case_id::text,model_id::text,version_key,semantic_hash,model_definition,created_at
       FROM finnor_os.underwriting_model_versions WHERE tenant_id=$1 AND id=$2`,
    [tenantId, modelVersionId],
  );
  const row = result.rows[0];
  if (!row) fail("MODEL_VERSION_NOT_FOUND", "Underwriting ModelVersion was not found in the authenticated tenant", { modelVersionId });
  const compiled = compileUnderwritingModel(row.model_definition);
  if (compiled.semanticHash !== row.semantic_hash) fail("MODEL_SEMANTIC_HASH_MISMATCH", "Stored ModelVersion hash does not match its definition", { modelVersionId });
  return { row, compiled };
}

export async function createUnderwritingModel(ctx: PeMutationContext, input: {
  investmentCaseId: string;
  modelKey: string;
  name: string;
}): Promise<Record<string, unknown>> {
  assertPeUuid(input.investmentCaseId, "investmentCaseId");
  assertPeText(input.name, "Underwriting model name");
  if (!/^[a-z][a-z0-9_.:-]{0,99}$/.test(input.modelKey)) fail("MODEL_SCHEMA_INVALID", "Underwriting modelKey is invalid");
  return peTransaction(ctx, async (_db, client) => {
    const investmentCase = await client.query("SELECT id FROM finnor_os.pe_investment_cases WHERE tenant_id=$1 AND id=$2", [ctx.auth.tenantId, input.investmentCaseId]);
    if (!investmentCase.rows[0]) throw new PeDomainError("PE_ENTITY_NOT_FOUND", "InvestmentCase was not found in the authenticated tenant");
    const inserted = await client.query<ModelRow>(
      `INSERT INTO finnor_os.underwriting_models(tenant_id,investment_case_id,model_key,name,created_by)
       VALUES($1,$2,$3,$4,$5) ON CONFLICT(tenant_id,investment_case_id,model_key) DO NOTHING RETURNING *`,
      [ctx.auth.tenantId, input.investmentCaseId, input.modelKey, input.name.trim(), createdBy(ctx)],
    );
    const row = inserted.rows[0] ?? (await client.query<ModelRow>(
      "SELECT * FROM finnor_os.underwriting_models WHERE tenant_id=$1 AND investment_case_id=$2 AND model_key=$3",
      [ctx.auth.tenantId, input.investmentCaseId, input.modelKey],
    )).rows[0]!;
    if (row.name !== input.name.trim()) fail("IDEMPOTENCY_CONFLICT", "Existing modelKey has different immutable metadata", { modelKey: input.modelKey });
    return recordShape(row as unknown as Record<string, unknown>);
  });
}

function validateSource(node: InputNode): void {
  const source = node.source;
  if (!source) return;
  if (source.kind === "p1_assumption" && !source.assumptionId) fail("MODEL_SCHEMA_INVALID", "P1 Assumption binding requires assumptionId", { nodeId: node.id });
  if (source.kind === "evidence_version" && (!source.evidenceVersionId || !source.valuePath)) fail("MODEL_SCHEMA_INVALID", "Evidence binding requires evidenceVersionId and valuePath", { nodeId: node.id });
  if (source.kind === "artifact_anchor" && (!source.documentId || !source.documentVersionId || !source.anchorId || !source.anchorHash)) fail("MODEL_SCHEMA_INVALID", "Artifact input binding requires exact DocumentVersion and anchor", { nodeId: node.id });
  if (source.kind !== "evidence_version" && source.valuePath !== undefined) fail("MODEL_SCHEMA_INVALID", "valuePath is reserved for an exact EvidenceVersion JSON path", { nodeId: node.id });
  if (source.kind !== "artifact_anchor" && source.valueSelector !== undefined) fail("MODEL_SCHEMA_INVALID", "valueSelector is reserved for an exact ArtifactAnchor period", { nodeId: node.id });
}

async function insertModelInputBindings(client: PeClient, ctx: PeMutationContext, investmentCaseId: string, modelVersionId: string, compiled: CompiledUnderwritingModel): Promise<void> {
  for (const node of Object.values(compiled.nodeById)) {
    if (node.kind !== "input" || !node.source) continue;
    validateSource(node);
    if (node.source.kind === "artifact_anchor") {
      const snapshot = (await client.query<{ ir: UnderwritingWorkbookIr }>(
        `SELECT snapshot.ir FROM finnor_os.artifact_ir_snapshots snapshot
          JOIN finnor_os.document_versions version ON version.tenant_id=snapshot.tenant_id AND version.id=snapshot.version_id
         WHERE snapshot.tenant_id=$1 AND version.document_id=$2 AND snapshot.version_id=$3
         ORDER BY snapshot.created_at DESC LIMIT 1`,
        [ctx.auth.tenantId, node.source.documentId, node.source.documentVersionId],
      )).rows[0];
      if (!snapshot) fail("ARTIFACT_ANCHOR_CONFLICT", "Artifact input binding references a missing SpreadsheetIR snapshot", { nodeId: node.id });
      boundUnderwritingCells(snapshot.ir, {
        anchorId: node.source.anchorId!, anchorHash: node.source.anchorHash!, valueSelector: node.source.valueSelector,
      }, node.shape, compiled.periods, { requireBoundHash: true, allowSeriesCellSelector: false });
    }
    await client.query(
      `INSERT INTO finnor_os.underwriting_model_input_bindings(
         tenant_id,investment_case_id,model_version_id,input_node_id,source_kind,assumption_id,evidence_version_id,
         document_id,document_version_id,anchor_id,anchor_hash,value_path,value_selector,stale_after_days,created_by
       ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [ctx.auth.tenantId, investmentCaseId, modelVersionId, node.id, node.source.kind,
        node.source.assumptionId ?? null, node.source.evidenceVersionId ?? null, node.source.documentId ?? null,
        node.source.documentVersionId ?? null, node.source.anchorId ?? null, node.source.anchorHash ?? null,
        node.source.valuePath ?? null, node.source.valueSelector ?? null, node.source.staleAfterDays ?? null, createdBy(ctx)],
    );
  }
}

export async function createUnderwritingModelVersion(ctx: PeMutationContext, input: {
  modelId: string;
  definition: UnderwritingModelIR;
  parentVersionId?: string;
}): Promise<Record<string, unknown>> {
  assertPeUuid(input.modelId, "modelId");
  if (input.parentVersionId) assertPeUuid(input.parentVersionId, "parentVersionId");
  let compiled: CompiledUnderwritingModel;
  try { compiled = compileUnderwritingModel(input.definition); } catch (error) {
    recordUnderwritingMetric({ tenantId: ctx.auth.tenantId }, "underwriting_model_compile_failures", 1, "count");
    throw error;
  }
  recordUnderwritingMetric({ tenantId: ctx.auth.tenantId }, "underwriting_model_nodes", input.definition.nodes.length, "count");
  return peTransaction(ctx, async (db, client) => {
    const model = (await client.query<ModelRow>("SELECT * FROM finnor_os.underwriting_models WHERE tenant_id=$1 AND id=$2", [ctx.auth.tenantId, input.modelId])).rows[0];
    if (!model) fail("MODEL_NOT_FOUND", "Underwriting model was not found in the authenticated tenant");
    if (input.definition.modelKey !== model.model_key) fail("MODEL_SCHEMA_INVALID", "ModelIR modelKey differs from its logical model", { expected: model.model_key, actual: input.definition.modelKey });
    const sameVersion = (await client.query<ModelVersionRow>(
      "SELECT * FROM finnor_os.underwriting_model_versions WHERE tenant_id=$1 AND model_id=$2 AND version_key=$3",
      [ctx.auth.tenantId, input.modelId, input.definition.modelVersion],
    )).rows[0];
    if (sameVersion) {
      if (sameVersion.semantic_hash !== compiled.semanticHash) fail("IDEMPOTENCY_CONFLICT", "Model version key already has different semantics");
      return recordShape(sameVersion as unknown as Record<string, unknown>);
    }
    const semanticallySame = (await client.query<ModelVersionRow>(
      "SELECT * FROM finnor_os.underwriting_model_versions WHERE tenant_id=$1 AND model_id=$2 AND semantic_hash=$3",
      [ctx.auth.tenantId, input.modelId, compiled.semanticHash],
    )).rows[0];
    if (semanticallySame) return recordShape(semanticallySame as unknown as Record<string, unknown>);
    const id = randomUUID();
    const inserted = await client.query<ModelVersionRow>(
      `INSERT INTO finnor_os.underwriting_model_versions(
         id,tenant_id,investment_case_id,model_id,version_key,schema_version,financial_convention_version,
         minimum_engine_version,semantic_hash,model_definition,parent_version_id,created_by
       ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12) RETURNING *`,
      [id, ctx.auth.tenantId, model.investment_case_id, input.modelId, input.definition.modelVersion,
        input.definition.schemaVersion, input.definition.financialConventionVersion, input.definition.minimumEngineVersion,
        compiled.semanticHash, JSON.stringify(input.definition), input.parentVersionId ?? null, createdBy(ctx)],
    );
    await insertModelInputBindings(client, ctx, model.investment_case_id, id, compiled);
    await recordBusinessEvent(db, {
      tenantId: ctx.auth.tenantId,
      entityType: "underwriting_model_version",
      entityId: id,
      eventType: "underwriting_model_version_created",
      payload: { investmentCaseId: model.investment_case_id, modelVersionId: id, modelId: input.modelId, semanticHash: compiled.semanticHash },
      source: "@finnor/private-equity",
    });
    return recordShape(inserted.rows[0] as unknown as Record<string, unknown>);
  });
}

export async function resolveCommitteeEbitdaScenario(ctx: PeMutationContext, input: {
  dealId: string;
  investmentCaseId: string;
  modelVersionId: string;
  baseRunId: string;
  selection: CommitteeEbitdaSelection;
}): Promise<UnderwritingScenario> {
  const { dealId, investmentCaseId, modelVersionId, baseRunId, selection } = input;
  const context = await peTransaction(ctx, async (_db, client) => {
    const { row, compiled } = await loadModelVersion(client, ctx.auth.tenantId, modelVersionId);
    const runtime = compiled.model.runtime;
    if (row.investment_case_id !== investmentCaseId || runtime?.entryValuationMethod !== "metric_multiple"
      || runtime.entryValuationMetric !== "EBITDA") {
      throw new PeDomainError("IC_SCENARIO_MODEL_CONFLICT", "Select a model version explicitly configured for entry EBITDA");
    }
    const base = (await client.query<StoredRunIntegrity & { world_at: Date }>(
      `SELECT run.id::text, run.world_at, run.input_hash, run.input_snapshot, run.result_hash, run.result
         FROM finnor_os.underwriting_runs run
         JOIN finnor_os.pe_ic_cases ic ON ic.tenant_id=run.tenant_id AND ic.investment_case_id=run.investment_case_id
        WHERE run.tenant_id=$1 AND run.id=$2 AND run.model_version_id=$3 AND run.scenario_id IS NULL
          AND run.status='SUCCEEDED' AND run.validity='VALID'
          AND ic.id=$4 AND ic.deal_id=$5 AND ic.investment_case_id=$6
          AND ic.state IN ('PREPARING','READY_FOR_REVIEW','QUESTIONS_OPEN')`,
      [ctx.auth.tenantId, baseRunId, modelVersionId, selection.icCaseId, dealId, investmentCaseId],
    )).rows[0];
    if (!base) throw new PeDomainError("IC_SCENARIO_MODEL_CONFLICT", "The base run and open Committee case must belong to the exact investment case");
    await assertStoredRunIntegrity(ctx.auth.tenantId, base, ctx, client);
    const multiple = base.input_snapshot.values["entry.multiple"];
    if (multiple?.status !== "KNOWN" || typeof multiple.value !== "string" || cmp(multiple.value, "0") <= 0) {
      throw new PeDomainError("IC_SCENARIO_MODEL_CONFLICT", "The base run must pin a positive entry multiple");
    }
    return { currency: runtime.currency, worldAt: base.world_at };
  }, { readOnly: true });

  const { review, digest } = await reviewFinancialDocuments(ctx, { entityType: "pe_deal", entityId: dealId }, undefined, selection.icCaseId);
  const matches = review.findings
    .filter(finding => finding.metric.toUpperCase() === "EBITDA" && finding.frequency === "annual"
      && finding.currency === context.currency && finding.unit === "currency" && finding.periodEnd.slice(0, 10) === selection.periodEnd)
    .flatMap(finding => finding.assertions.filter(assertion => assertion.source.versionId === selection.documentVersionId));
  const assertion = matches[0];
  if (matches.length !== 1 || !assertion || cmp(assertion.value, "0") <= 0) {
    throw new PeDomainError("IC_SCENARIO_SOURCE_CONFLICT", "Select one admitted positive EBITDA assertion with the exact period and model currency");
  }
  const knownAtCutoff = await peTransaction(ctx, async (_db, client) => Boolean((await client.query(
    "SELECT 1 FROM finnor_os.document_versions WHERE tenant_id=$1 AND id=$2 AND created_at <= $3",
    [ctx.auth.tenantId, selection.documentVersionId, context.worldAt],
  )).rows[0]), { readOnly: true });
  if (!knownAtCutoff) throw new PeDomainError("IC_SCENARIO_SOURCE_CONFLICT", "The source version postdates the base run cutoff");

  return {
    schemaVersion: "underwriting-scenario.v1",
    name: `Committee EBITDA ${selection.periodEnd} · ${selection.documentVersionId}`,
    overrides: [{ nodeId: "entry.metric_value", value: assertion.value, reason: "Conditional Committee source assertion" }],
    committeeEbitdaBasis: {
      ...selection, dealId, baseRunId, reviewDigest: digest, documentId: assertion.source.documentId,
      byteSha256: assertion.source.sha256, location: documentSourceLocation(assertion.source.anchor),
    },
  };
}

async function verifyCommitteeEbitdaScenario(
  ctx: PeMutationContext, investmentCaseId: string, modelVersionId: string, scenario?: UnderwritingScenario,
): Promise<void> {
  const basis = scenario?.committeeEbitdaBasis;
  if (!scenario || !basis) return;
  const current = await resolveCommitteeEbitdaScenario(ctx, {
    dealId: basis.dealId, investmentCaseId, modelVersionId, baseRunId: basis.baseRunId,
    selection: { icCaseId: basis.icCaseId, documentVersionId: basis.documentVersionId, periodEnd: basis.periodEnd },
  });
  if (scenarioHash(current) !== scenarioHash(scenario) || current.name !== scenario.name
    || canonicalSerialize(current.overrides) !== canonicalSerialize(scenario.overrides)) {
    throw new PeDomainError("IC_SCENARIO_SOURCE_CONFLICT", "The Committee source basis changed after this scenario was grounded");
  }
}

export async function createUnderwritingScenario(ctx: PeMutationContext, input: {
  investmentCaseId: string;
  modelVersionId: string;
  scenario: UnderwritingScenario;
  parentScenarioId?: string;
}): Promise<Record<string, unknown>> {
  assertPeUuid(input.investmentCaseId, "investmentCaseId");
  assertPeUuid(input.modelVersionId, "modelVersionId");
  if (input.parentScenarioId) assertPeUuid(input.parentScenarioId, "parentScenarioId");
  await verifyCommitteeEbitdaScenario(ctx, input.investmentCaseId, input.modelVersionId, input.scenario);
  const hash = scenarioHash(input.scenario);
  return peTransaction(ctx, async (_db, client) => {
    const { row, compiled } = await loadModelVersion(client, ctx.auth.tenantId, input.modelVersionId);
    if (row.investment_case_id !== input.investmentCaseId) fail("MODEL_VERSION_NOT_FOUND", "ModelVersion is not attached to the requested InvestmentCase");
    const seen = new Set<string>();
    for (const override of input.scenario.overrides) {
      if (seen.has(override.nodeId) || compiled.nodeById[override.nodeId]?.kind !== "input") fail("SCENARIO_INVALID_TARGET", "Scenario target must be a unique InputNode", { nodeId: override.nodeId });
      seen.add(override.nodeId);
    }
    const definition = { ...input.scenario, semanticHash: hash };
    const inserted = await client.query(
      `INSERT INTO finnor_os.underwriting_scenarios(
         tenant_id,investment_case_id,model_version_id,parent_scenario_id,name,semantic_hash,definition,created_by
       ) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8)
       ON CONFLICT(tenant_id,model_version_id,semantic_hash) DO NOTHING RETURNING *`,
      [ctx.auth.tenantId, input.investmentCaseId, input.modelVersionId, input.parentScenarioId ?? null,
        input.scenario.name, hash, JSON.stringify(definition), createdBy(ctx)],
    );
    const result = inserted.rows[0] ?? (await client.query(
      "SELECT * FROM finnor_os.underwriting_scenarios WHERE tenant_id=$1 AND model_version_id=$2 AND semantic_hash=$3",
      [ctx.auth.tenantId, input.modelVersionId, hash],
    )).rows[0];
    return recordShape(result as Record<string, unknown>);
  });
}

function parseExactJsonValue(raw: string | null, node: InputNode): ModelValue | null {
  if (raw === null) return null;
  if (node.shape === "scalar") {
    if (node.valueType === "decimal") {
      const unquoted = raw.startsWith('"') ? JSON.parse(raw) : raw;
      if (typeof unquoted !== "string") fail("INVALID_DECIMAL", "Bound financial input is not an exact decimal string or JSON number token", { nodeId: node.id });
      return decimal(unquoted);
    }
    const parsed = JSON.parse(raw) as unknown;
    if (node.valueType === "boolean") {
      if (typeof parsed !== "boolean") fail("TYPE_MISMATCH", "Bound input is not boolean", { nodeId: node.id });
      return parsed;
    }
    if (typeof parsed !== "string") fail("TYPE_MISMATCH", "Bound date/text input is not a string", { nodeId: node.id });
    return parsed;
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) fail("TYPE_MISMATCH", "Bound series input is not an object", { nodeId: node.id });
  const output: Record<string, string | boolean> = {};
  for (const [periodId, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (node.valueType === "decimal") {
      if (typeof value !== "string") fail("INVALID_DECIMAL", "Bound series financial values must be decimal strings to avoid JSON float ambiguity", { nodeId: node.id, periodId });
      output[periodId] = decimal(value);
    } else if (node.valueType === "boolean") {
      if (typeof value !== "boolean") fail("TYPE_MISMATCH", "Bound boolean series has an invalid item", { nodeId: node.id, periodId });
      output[periodId] = value;
    } else {
      if (typeof value !== "string") fail("TYPE_MISMATCH", "Bound text/date series has an invalid item", { nodeId: node.id, periodId });
      output[periodId] = value;
    }
  }
  return output;
}

function stalenessStatus(worldAt: string, sourceAt: string | null, staleAfterDays: number | null): InputTruthStatus {
  if (staleAfterDays === null || sourceAt === null) return "KNOWN";
  const age = new Date(worldAt).getTime() - new Date(sourceAt).getTime();
  return age > staleAfterDays * 86_400_000 ? "STALE" : "KNOWN";
}

function unknownInput(node: InputNode, reason: string): ResolvedInput {
  return {
    nodeId: node.id, valueType: node.valueType, unit: node.unit, ...(node.currency ? { currency: node.currency } : {}),
    shape: node.shape, value: null, truthClass: "UNKNOWN", status: "UNKNOWN", provenance: [], reason,
  };
}

async function resolveAssumption(client: PeClient, tenantId: string, investmentCaseId: string, worldAt: string, node: InputNode, binding: InputBindingRow): Promise<ResolvedInput> {
  const row = (await client.query<{
    history_id: string; entity_version: number; state: string; value_type: string; value_text: string | null;
    currency_code: string | null; unit: string | null; recorded_at: Date; observed_at: Date | null;
  }>(
    `SELECT id::text history_id,entity_version,snapshot->>'state' state,snapshot->>'value_type' value_type,
            (snapshot->'value')::text value_text,snapshot->>'currency_code' currency_code,snapshot->>'unit' unit,
            recorded_at,observed_at
       FROM finnor_os.canonical_entity_versions
      WHERE tenant_id=$1 AND entity_type='pe_assumption' AND entity_id=$2 AND recorded_at<=$3::timestamptz
      ORDER BY recorded_at DESC,entity_version DESC LIMIT 1`,
    [tenantId, binding.assumption_id, worldAt],
  )).rows[0];
  if (!row) return unknownInput(node, "NO_ASSUMPTION_VERSION_KNOWN_AT_WORLD_AT");
  const typeOkay = (row.value_type === "currency" && node.unit === "money")
    || (row.value_type === "percent" && node.unit === "rate")
    || (row.value_type === "number" && node.valueType === "decimal")
    || (row.value_type === "boolean" && node.valueType === "boolean")
    || (row.value_type === "date" && node.valueType === "date")
    || (row.value_type === "text" && node.valueType === "text")
    || (row.value_type === "json" && node.shape === "series");
  const currencyOkay = node.unit !== "money" || row.currency_code === node.currency;
  const unitOkay = !row.unit || row.unit === node.unit;
  const provenance: InputProvenanceRef[] = [{
    kind: "p1_assumption", id: binding.assumption_id!, versionId: row.history_id,
    effectiveAt: asIso(row.recorded_at), ...(row.observed_at ? { observedAt: asIso(row.observed_at) } : {}),
  }];
  const evidence = await client.query<{ evidence_version_id: string; retrieved_at: Date }>(
    `SELECT link.evidence_version_id::text,evidence.retrieved_at
       FROM finnor_os.pe_evidence_links link
       JOIN finnor_os.evidence_source_versions evidence ON evidence.id=link.evidence_version_id
      WHERE link.tenant_id=$1 AND link.entity_type='pe_assumption' AND link.entity_id=$2
        AND link.archived_at IS NULL AND link.created_at<=$3::timestamptz AND evidence.retrieved_at<=$3::timestamptz
      ORDER BY evidence.retrieved_at,evidence.id LIMIT 31`,
    [tenantId, binding.assumption_id, worldAt],
  );
  provenance.push(...evidence.rows.map((item) => ({ kind: "evidence_version" as const, id: item.evidence_version_id, retrievedAt: asIso(item.retrieved_at) })));
  const status: InputTruthStatus = row.state !== "active" ? "UNKNOWN"
    : !typeOkay || !currencyOkay || !unitOkay ? "CONFLICTING"
      : stalenessStatus(worldAt, asIso(row.observed_at ?? row.recorded_at), binding.stale_after_days);
  return {
    nodeId: node.id, valueType: node.valueType, unit: node.unit, ...(node.currency ? { currency: node.currency } : {}),
    shape: node.shape, value: status === "UNKNOWN" ? null : parseExactJsonValue(row.value_text, node),
    truthClass: "CANONICAL_ASSUMPTION", status, provenance,
    ...(status === "UNKNOWN" ? { reason: `ASSUMPTION_${row.state.toUpperCase()}_AT_WORLD_AT` } : {}),
    ...(status === "CONFLICTING" ? { reason: "ASSUMPTION_TYPE_UNIT_OR_CURRENCY_CONFLICT" } : {}),
    ...(status === "STALE" ? { reason: "ASSUMPTION_EXCEEDS_DECLARED_STALENESS_POLICY" } : {}),
  };
}

async function resolveEvidence(client: PeClient, tenantId: string, worldAt: string, node: InputNode, binding: InputBindingRow): Promise<ResolvedInput> {
  const row = (await client.query<{
    value_text: string | null; scope: string; source_tenant: string | null; as_of: Date; retrieved_at: Date; content_hash: string;
  }>(
    `SELECT (snapshot #> string_to_array($4,'.'))::text value_text,scope,tenant_id::text source_tenant,as_of,retrieved_at,content_hash
       FROM finnor_os.evidence_source_versions
      WHERE id=$2 AND retrieved_at<=$3::timestamptz AND (scope='public' OR tenant_id=$1)`,
    [tenantId, binding.evidence_version_id, worldAt, binding.value_path],
  )).rows[0];
  if (!row) return unknownInput(node, "EVIDENCE_VERSION_NOT_KNOWN_AT_WORLD_AT_OR_NOT_VISIBLE");
  if (row.value_text === null) return unknownInput(node, "EVIDENCE_VALUE_PATH_MISSING");
  const status = stalenessStatus(worldAt, asIso(row.as_of), binding.stale_after_days);
  return {
    nodeId: node.id, valueType: node.valueType, unit: node.unit, ...(node.currency ? { currency: node.currency } : {}), shape: node.shape,
    value: parseExactJsonValue(row.value_text, node), truthClass: "OBSERVED_FACT", status,
    provenance: [{ kind: "evidence_version", id: binding.evidence_version_id!, semanticHash: row.content_hash, effectiveAt: asIso(row.as_of), retrievedAt: asIso(row.retrieved_at) }],
    ...(status === "STALE" ? { reason: "EVIDENCE_EXCEEDS_DECLARED_STALENESS_POLICY" } : {}),
  };
}

async function resolveArtifactInput(client: PeClient, tenantId: string, worldAt: string, node: InputNode, binding: InputBindingRow, periods: readonly { id: string }[]): Promise<ResolvedInput> {
  const row = (await client.query<{ created_at: Date; calculation_status: string; ir: UnderwritingWorkbookIr }>(
    `SELECT version.created_at,snapshot.calculation_status,snapshot.ir
       FROM finnor_os.document_versions version
       JOIN finnor_os.artifact_ir_snapshots snapshot ON snapshot.tenant_id=version.tenant_id AND snapshot.version_id=version.id
      WHERE version.tenant_id=$1 AND version.document_id=$2 AND version.id=$3 AND version.created_at<=$4::timestamptz
      ORDER BY snapshot.created_at DESC LIMIT 1`,
    [tenantId, binding.document_id, binding.document_version_id, worldAt],
  )).rows[0];
  if (!row) return unknownInput(node, "ARTIFACT_VERSION_NOT_KNOWN_AT_WORLD_AT_OR_NOT_VISIBLE");
  let cells;
  try {
    cells = boundUnderwritingCells(row.ir, {
      anchorId: binding.anchor_id!, anchorHash: binding.anchor_hash!, valueSelector: binding.value_selector,
    }, node.shape, periods, { requireBoundHash: true, allowSeriesCellSelector: false });
  } catch (error) {
    if (error instanceof UnderwritingError && error.code === "ARTIFACT_ANCHOR_CONFLICT") {
      return { ...unknownInput(node, "ARTIFACT_ANCHOR_STALE_OR_MISSING"), status: "CONFLICTING", truthClass: "EXTERNAL_CALCULATED_COMPARISON" };
    }
    return { ...unknownInput(node, "ARTIFACT_BINDING_SHAPE_OR_RANGE_UNSUPPORTED"), status: "UNSUPPORTED", truthClass: "EXTERNAL_CALCULATED_COMPARISON" };
  }
  const observed = cells.map((cell) => ({ cell, observed: observedUnderwritingCell(cell.node, row.calculation_status) }));
  const status: InputTruthStatus = observed.some((item) => item.observed.calculationStatus === "stale") ? "STALE"
    : observed.some((item) => item.observed.calculationStatus !== "verified" || item.observed.value === null) ? "UNKNOWN" : "KNOWN";
  const anyCalculated = observed.some((item) => item.observed.calculated);
  const rawJson = status === "UNKNOWN" ? null : node.shape === "scalar"
    ? JSON.stringify(observed[0]!.observed.value)
    : JSON.stringify(Object.fromEntries(observed.map((item) => [item.cell.selector!, item.observed.value])));
  return {
    nodeId: node.id, valueType: node.valueType, unit: node.unit, ...(node.currency ? { currency: node.currency } : {}), shape: node.shape,
    value: status === "UNKNOWN" ? null : parseExactJsonValue(rawJson, node),
    truthClass: anyCalculated ? "EXTERNAL_CALCULATED_COMPARISON" : "OBSERVED_FACT",
    status,
    provenance: [{ kind: "artifact_anchor", id: binding.document_id!, versionId: binding.document_version_id!, anchorId: binding.anchor_id!, semanticHash: binding.anchor_hash!, effectiveAt: asIso(row.created_at) }],
    ...(status === "STALE" ? { reason: "ARTIFACT_CALCULATION_STALE" } : {}),
    ...(status === "UNKNOWN" ? { reason: "ARTIFACT_VALUE_UNCALCULATED_OR_UNKNOWN" } : {}),
  };
}

function explicitResolved(node: InputNode, input: ExplicitUnderwritingInput | undefined): ResolvedInput {
  if (!input) return unknownInput(node, "EXPLICIT_INPUT_NOT_SUPPLIED");
  if(input.provenance?.some(ref=>ref.kind==="primary_finding"))fail("MODEL_SCHEMA_INVALID","Primary provenance requires the exact scoped primary-finding owner binding",{nodeId:node.id});
  if (input.truthClass === "DERIVED_VALUE" || input.truthClass === "EXTERNAL_CALCULATED_COMPARISON" || input.truthClass === "UNKNOWN" || input.truthClass === "SCENARIO_OVERRIDE") {
    fail("MODEL_SCHEMA_INVALID", "Explicit base input has an invalid truth class", { nodeId: node.id, truthClass: input.truthClass });
  }
  return {
    nodeId: node.id, valueType: node.valueType, unit: node.unit, ...(node.currency ? { currency: node.currency } : {}), shape: node.shape,
    value: input.value, truthClass: input.truthClass, status: input.status ?? "KNOWN",
    provenance: input.provenance ?? [{ kind: "human_input", id: node.id }], ...(input.reason ? { reason: input.reason } : {}),
  };
}

async function resolveInputSnapshot(client: PeClient, tenantId: string, row: ModelVersionRow, compiled: CompiledUnderwritingModel, worldAt: string, explicitInputs: Readonly<Record<string, ExplicitUnderwritingInput>>, derivedInputs:Readonly<Record<string,ResolvedInput>>={}): Promise<Readonly<UnderwritingInputSnapshot>> {
  const bindings = await client.query<InputBindingRow>(
    `SELECT input_node_id,source_kind,assumption_id::text,evidence_version_id::text,document_id::text,document_version_id::text,
            anchor_id,anchor_hash,value_path,value_selector,stale_after_days
       FROM finnor_os.underwriting_model_input_bindings WHERE tenant_id=$1 AND model_version_id=$2`,
    [tenantId, row.id],
  );
  const byNode = new Map(bindings.rows.map((binding) => [binding.input_node_id, binding]));
  const resolved: Record<string, ResolvedInput> = {};
  for (const node of Object.values(compiled.nodeById)) {
    if (node.kind !== "input") continue;
    const binding = byNode.get(node.id);
    if(derivedInputs[node.id]){
      if(explicitInputs[node.id]||binding&&!["explicit","model_parameter"].includes(binding.source_kind))fail("MODEL_SCHEMA_INVALID","Typed derivation cannot shadow an explicit or bound source",{nodeId:node.id});
      resolved[node.id]=derivedInputs[node.id]!;
    } else if (!binding || binding.source_kind === "explicit" || binding.source_kind === "model_parameter") {
      resolved[node.id] = explicitResolved(node, explicitInputs[node.id]);
    } else if (binding.source_kind === "p1_assumption") {
      resolved[node.id] = await resolveAssumption(client, tenantId, row.investment_case_id, worldAt, node, binding);
    } else if (binding.source_kind === "evidence_version") {
      resolved[node.id] = await resolveEvidence(client, tenantId, worldAt, node, binding);
    } else {
      resolved[node.id] = await resolveArtifactInput(client, tenantId, worldAt, node, binding, compiled.periods);
    }
  }
  for (const nodeId of Object.keys(explicitInputs)) {
    const node = compiled.nodeById[nodeId];
    if (!node || node.kind !== "input") fail("MISSING_DEPENDENCY", "Explicit input targets an unknown node", { nodeId });
    const binding = byNode.get(nodeId);
    if (binding && !["explicit", "model_parameter"].includes(binding.source_kind)) fail("IDEMPOTENCY_CONFLICT", "Explicit input cannot shadow an exact bound source; use a Scenario override", { nodeId });
  }
  return sealInputSnapshot({ schemaVersion: "underwriting-input-snapshot.v1", investmentCaseId: row.investment_case_id, worldAt, values: resolved });
}

async function loadScenario(client: PeClient, tenantId: string, scenarioId: string | undefined, row: ModelVersionRow): Promise<UnderwritingScenario | undefined> {
  if (!scenarioId) return undefined;
  const scenario = (await client.query<{ definition: UnderwritingScenario; semantic_hash: string }>(
    "SELECT definition,semantic_hash FROM finnor_os.underwriting_scenarios WHERE tenant_id=$1 AND investment_case_id=$2 AND model_version_id=$3 AND id=$4",
    [tenantId, row.investment_case_id, row.id, scenarioId],
  )).rows[0];
  if (!scenario) fail("SCENARIO_INVALID_TARGET", "Scenario is not attached to the exact ModelVersion and InvestmentCase");
  if (scenarioHash(scenario.definition) !== scenario.semantic_hash) fail("MODEL_SEMANTIC_HASH_MISMATCH", "Stored Scenario hash mismatch");
  return scenario.definition;
}

export interface PreparedRun {
  row: ModelVersionRow;
  compiled: CompiledUnderwritingModel;
  baseSnapshot: Readonly<UnderwritingInputSnapshot>;
  effectiveSnapshot: Readonly<UnderwritingInputSnapshot>;
  scenario?: UnderwritingScenario;
  scenarioSemanticHash?: string;
  parentRun?: {
    id: string;
    inputHash: string;
    resultHash: string;
    worldAt: string;
    result: Readonly<UnderwritingRunResult>;
  };
  parentBasis?: Readonly<BranchParentRef>;
  branchBasis?: Readonly<BranchParentBasis>;
}

function underwritingRunLockKey(tenantId: string, idempotencyKey: string): string {
  // A sensitivity holds one lock for its whole family of reserved cell keys.
  return `${tenantId}:${idempotencyKey.replace(/:cell:\d+:\d+$/, "")}`;
}

function underwritingRunEvent(
  tenantId: string,
  investmentCaseId: string,
  modelVersionId: string,
  runId: string,
  result: UnderwritingRunResult,
  confidential: boolean,
  scenarioId?: string,
): RecordEventParams {
  return {
    tenantId,
    entityType: "underwriting_run",
    entityId: runId,
    eventType: confidential ? "underwriting_confidential_run_recorded"
      : result.status === "FAILED" || result.validity !== "VALID" ? "underwriting_run_invalid" : "underwriting_run_completed",
    payload: {
      investmentCaseId, modelVersionId, runId, scenarioId: scenarioId ?? null,
      resultHash: result.resultSemanticHash,
      ...(!confidential ? { validity: result.validity } : {}),
    },
    source: "@finnor/private-equity",
  };
}

export async function createUnderwritingSensitivity(ctx: PeMutationContext, input: {
  baseRunId: string;
  definition: SensitivityDefinition;
  idempotencyKey: string;
}): Promise<Record<string, unknown>> {
  assertPeUuid(input.baseRunId, "baseRunId");
  assertPeText(input.idempotencyKey, "sensitivity idempotencyKey");
  if (input.definition.schemaVersion !== "underwriting-sensitivity.v1" || !input.definition.name.trim()) fail("MODEL_SCHEMA_INVALID", "Sensitivity definition is invalid");
  const { tenantId } = ctx.auth;
  const base = await peTransaction(ctx, async (_db, client) => {
    const run = (await client.query<StoredRunIntegrity & {
      investment_case_id: string; model_version_id: string;
    }>("SELECT id::text,investment_case_id::text,model_version_id::text,input_hash,input_snapshot,result_hash,result FROM finnor_os.underwriting_runs WHERE tenant_id=$1 AND id=$2", [tenantId, input.baseRunId])).rows[0];
    if (!run) throw new PeDomainError("PE_ENTITY_NOT_FOUND", "Base Underwriting Run was not found in the authenticated tenant");
    await assertStoredRunIntegrity(tenantId, run, ctx, client);
    refuseUnadmittedConfidentialSink(run.input_snapshot);
    const { compiled } = await loadModelVersion(client, tenantId, run.model_version_id);
    return { run, compiled };
  }, { readOnly: true });

  const started = Date.now();
  const { cellCount, definitionSemanticHash: definitionHash, evaluateCells } = prepareSensitivitySweep(base.compiled, base.run.input_snapshot, input.definition);
  const investmentCaseId = base.run.investment_case_id;
  const modelVersionId = base.run.model_version_id;
  const worldAt = base.run.input_snapshot.worldAt;
  const actor = createdBy(ctx);
  const columns = input.definition.columnAxis?.values.length ?? 1;
  const keyAt = (row: number, column: number) => `${input.idempotencyKey}:cell:${row}:${column}`;
  const keys = Array.from({ length: cellCount }, (_item, index) => keyAt(Math.floor(index / columns), index % columns));
  if (keys.at(-1)!.length > 240) fail("MODEL_SCHEMA_INVALID", "Underwriting idempotency key exceeds 240 characters");

  const stored = await peTransaction(ctx, async (db, client) => {
    const sensitivityKey = `${tenantId}:${input.baseRunId}:${definitionHash}`;
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 4260))", [underwritingRunLockKey(tenantId, keys[0]!)]);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 4261))", [sensitivityKey]);

    const previous = (await client.query<{ id: string; status: string }>(
      "SELECT id::text,status FROM finnor_os.underwriting_sensitivities WHERE tenant_id=$1 AND base_run_id=$2 AND definition_hash=$3",
      [tenantId, input.baseRunId, definitionHash],
    )).rows[0];
    const sensitivityId = previous?.id ?? randomUUID();

    const existing = new Map((await client.query<StoredRunIntegrity & {
      idempotency_key: string; investment_case_id: string; model_version_id: string; world_at: Date;
    }>(
      `SELECT id::text,idempotency_key,investment_case_id::text,model_version_id::text,world_at,input_hash,result_hash,input_snapshot,result
         FROM finnor_os.underwriting_runs WHERE tenant_id=$1 AND idempotency_key=ANY($2::text[])`,
      [tenantId, keys],
    )).rows.map((run) => [run.idempotency_key, run]));

    const cells: { rowIndex: number; columnIndex: number; runId: string; overrides: ScenarioOverride[]; resultHash: string }[] = [];
    const batch: {
      runId: string; key: string; inputJson: string; resultJson: string; cell: EvaluatedSensitivityCell;
    }[] = [];
    let bytes = 0;
    async function flushRuns() {
      if (!batch.length) return;
      const parameters: unknown[] = [tenantId, investmentCaseId, modelVersionId, worldAt,
        UNDERWRITING_ENGINE_VERSION, base.compiled.semanticHash, actor];
      const values = batch.map(({ runId, key, inputJson, resultJson, cell }) => {
        const offset = parameters.length;
        parameters.push(runId, cell.snapshot.semanticHash, inputJson, cell.result.resultSemanticHash, resultJson,
          cell.result.status, cell.result.validity, cell.result.failure?.code ?? null, key);
        return `($${offset + 1},$1,$2,$3,$4,$5,$6,$${offset + 2},$${offset + 3}::jsonb,
          $${offset + 4},$${offset + 5}::jsonb,$${offset + 6},$${offset + 7},$${offset + 8},$${offset + 9},$7)`;
      });
      await client.query(
        `INSERT INTO finnor_os.underwriting_runs(
           id,tenant_id,investment_case_id,model_version_id,world_at,engine_version,model_semantic_hash,
           input_hash,input_snapshot,result_hash,result,status,validity,failure_code,idempotency_key,created_by
         ) VALUES ${values.join(",")}`, parameters,
      );
      for (const { runId, cell } of batch) await bindPrimaryConsumerDependencies(ctx, client, runId, cell.snapshot);
      await recordBusinessEvents(db, batch.map(({ runId, cell }) =>
        underwritingRunEvent(tenantId, investmentCaseId, modelVersionId, runId, cell.result, false)));
      batch.length = 0;
      bytes = 0;
    }

    let failed = 0;
    for (const cell of evaluateCells()) {
      const { rowIndex, columnIndex, snapshot, scenarioSemanticHash, result, overrides } = cell;
      if (result.engineVersion !== UNDERWRITING_ENGINE_VERSION
        || result.modelSemanticHash !== base.compiled.semanticHash
        || result.inputSemanticHash !== snapshot.semanticHash
        || result.scenarioSemanticHash !== scenarioSemanticHash) {
        fail("RESULT_SEMANTIC_HASH_MISMATCH", "Sensitivity cell result does not match its exact engine/model/input/scenario identity");
      }
      await assertEvidenceSnapshotCurrent(ctx, snapshot, client, true);
      const key = keyAt(rowIndex, columnIndex);
      const priorRun = existing.get(key);
      const runId = priorRun?.id ?? randomUUID();
      if (priorRun) {
        await assertStoredRunIntegrity(tenantId, priorRun, ctx, client);
        if (priorRun.investment_case_id !== investmentCaseId || priorRun.model_version_id !== modelVersionId
          || asIso(priorRun.world_at) !== worldAt || priorRun.input_hash !== snapshot.semanticHash
          || priorRun.result_hash !== result.resultSemanticHash) {
          fail("IDEMPOTENCY_CONFLICT", "Idempotency key is already bound to a different underwriting execution");
        }
      } else if (!previous) {
        const inputJson = JSON.stringify(snapshot);
        const resultJson = JSON.stringify(result);
        const length = Buffer.byteLength(inputJson) + Buffer.byteLength(resultJson);
        if (batch.length >= 256 || bytes + length > 4 * 1024 * 1024) await flushRuns();
        batch.push({ runId, key, inputJson, resultJson, cell });
        bytes += length;
      }
      cells.push({ rowIndex, columnIndex, overrides, runId, resultHash: result.resultSemanticHash });
      if (result.status === "FAILED") failed += 1;
    }
    const status = failed === 0 ? "SUCCEEDED" : failed === cellCount ? "FAILED" : "PARTIAL";
    if (previous) {
      const storedCells = await client.query(
        "SELECT row_index,column_index,run_id::text,coordinates FROM finnor_os.underwriting_sensitivity_cells WHERE tenant_id=$1 AND sensitivity_id=$2 ORDER BY row_index,column_index",
        [tenantId, sensitivityId],
      );
      return { id: sensitivityId, replayed: true, status: previous.status, cells: storedCells.rows.map(recordShape), failed };
    }

    await flushRuns();
    await client.query(
      `INSERT INTO finnor_os.underwriting_sensitivities(
         id,tenant_id,investment_case_id,model_version_id,base_run_id,name,definition_hash,definition,status,cell_count,created_by
       ) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11)`,
      [sensitivityId, tenantId, investmentCaseId, modelVersionId, input.baseRunId, input.definition.name.trim(),
        definitionHash, JSON.stringify(input.definition), status, cellCount, actor],
    );
    for (let offset = 0; offset < cells.length; offset += 256) {
      const records = cells.slice(offset, offset + 256).map((cell) => ({
        run_id: cell.runId, row_index: cell.rowIndex, column_index: cell.columnIndex,
        coordinates: { overrides: cell.overrides, resultHash: cell.resultHash },
      }));
      await client.query(
        `INSERT INTO finnor_os.underwriting_sensitivity_cells(
           tenant_id,investment_case_id,model_version_id,sensitivity_id,run_id,row_index,column_index,coordinates
         ) SELECT $2,$3,$4,$5,row.run_id,row.row_index,row.column_index,row.coordinates
             FROM json_to_recordset($1::json) AS row(run_id uuid,row_index integer,column_index integer,coordinates jsonb)`,
        [JSON.stringify(records), tenantId, investmentCaseId, modelVersionId, sensitivityId],
      );
    }
    await recordBusinessEvent(db, {
      tenantId, entityType: "underwriting_sensitivity", entityId: sensitivityId,
      eventType: "underwriting_sensitivity_completed",
      payload: { investmentCaseId, modelVersionId, sensitivityId, baseRunId: input.baseRunId, status, cellCount },
      source: "@finnor/private-equity",
    });
    return { id: sensitivityId, replayed: false, status, cells, failed };
  }, { isolation: "read committed" });
  const metricContext = { tenantId, investmentCaseId, modelVersionId };
  const { failed, ...response } = stored;
  recordUnderwritingMetric(metricContext, "underwriting_sensitivity_runs", 1, "count");
  recordUnderwritingMetric(metricContext, "underwriting_sensitivity_cells", cellCount, "count");
  if (failed) recordUnderwritingMetric(metricContext, "underwriting_sensitivity_failures", failed, "count");
  recordUnderwritingMetric(metricContext, "underwriting_run_latency", Date.now() - started, "milliseconds");
  return response;
}

export async function prepareUnderwritingRun(ctx: PeMutationContext, input: Omit<CreateUnderwritingRunInput, "idempotencyKey" | "workId">): Promise<PreparedRun> {
  assertPeUuid(input.investmentCaseId, "investmentCaseId");
  assertPeUuid(input.modelVersionId, "modelVersionId");
  if (input.scenarioId) assertPeUuid(input.scenarioId, "scenarioId");
  if (input.baseRunId) assertPeUuid(input.baseRunId, "baseRunId");
  if (input.baseRunId && input.explicitInputs) fail("MODEL_SCHEMA_INVALID", "A pinned base Run cannot be combined with newly resolved explicit inputs");
  const worldAt = normalizedWorldAt(input.worldAt);
  if(input.baseRunId&&input.evidenceDerivationInputs)fail("MODEL_SCHEMA_INVALID","Pinned base Run cannot combine newly resolved derivations");
  if(input.baseRunId&&input.primaryFindingInputs)fail("MODEL_SCHEMA_INVALID","Pinned base Run cannot combine newly resolved primary findings");
  if(input.baseRunId&&input.confidentialInputs)fail("MODEL_SCHEMA_INVALID","Pinned base Run cannot combine newly resolved confidential inputs");
  const derivedInputs=await resolveEvidenceUnderwritingInputs(ctx,input.investmentCaseId,input.modelVersionId,input.evidenceDerivationInputs??{});
  const primaryInputs=await resolvePrimaryUnderwritingInputs(ctx,input.investmentCaseId,input.modelVersionId,input.primaryFindingInputs??{});
  if(Object.keys(primaryInputs).some(id=>derivedInputs[id]))fail("MODEL_SCHEMA_INVALID","One model input cannot bind a derived value and a primary finding");
  Object.assign(derivedInputs,primaryInputs);
  const confidentialInputs=await resolveConfidentialUnderwritingInputs(ctx,input.investmentCaseId,input.modelVersionId,input.confidentialInputs??{});
  if(Object.keys(confidentialInputs).some(id=>derivedInputs[id]||input.explicitInputs?.[id]))
    fail("MODEL_SCHEMA_INVALID","A confidential input cannot shadow another input source");
  Object.assign(derivedInputs,confidentialInputs);
  const prepared = await peTransaction(ctx, async (_db, client) => {
    const { row, compiled } = await loadModelVersion(client, ctx.auth.tenantId, input.modelVersionId);
    if (row.investment_case_id !== input.investmentCaseId) fail("MODEL_VERSION_NOT_FOUND", "ModelVersion is not attached to the requested InvestmentCase");
    const clock = (await client.query<{ now: Date }>("SELECT transaction_timestamp() now")).rows[0]!.now;
    if (new Date(worldAt).getTime() > clock.getTime()) fail("INVALID_PERIOD", "worldAt cannot be in the future");
    const scenario = await loadScenario(client, ctx.auth.tenantId, input.scenarioId, row);
    if (scenario?.committeeEbitdaBasis && input.baseRunId !== scenario.committeeEbitdaBasis.baseRunId) {
      throw new PeDomainError("IC_SCENARIO_MODEL_CONFLICT", "The source scenario requires its exact base run");
    }
    if (scenario?.branchBasis && input.baseRunId !== scenario.branchBasis.parentRunId) {
      fail("SCENARIO_INVALID_TARGET", "Scenario declares an immutable parent run and requires that exact baseRunId", {
        expectedParentRunId: scenario.branchBasis.parentRunId,
        actualBaseRunId: input.baseRunId ?? null,
      });
    }
    let parentRun: PreparedRun["parentRun"];
    let parentBasis: Readonly<BranchParentRef> | undefined;
    let branchBasis: Readonly<BranchParentBasis> | undefined;
    const baseSnapshot = input.baseRunId ? await (async () => {
      const base = (await client.query<StoredRunIntegrity & { investment_case_id: string; model_version_id: string; scenario_id: string | null; world_at: Date }>(
        `SELECT id::text,investment_case_id::text,model_version_id::text,scenario_id::text,world_at,
                input_hash,input_snapshot,result_hash,result
           FROM finnor_os.underwriting_runs WHERE tenant_id=$1 AND id=$2`,
        [ctx.auth.tenantId, input.baseRunId],
      )).rows[0];
      if (!base) throw new PeDomainError("PE_ENTITY_NOT_FOUND", "Pinned base Underwriting Run was not found in the authenticated tenant");
      await assertStoredRunIntegrity(ctx.auth.tenantId, base,ctx,client);
      if (base.investment_case_id !== input.investmentCaseId || base.model_version_id !== input.modelVersionId || base.scenario_id !== null || asIso(base.world_at) !== worldAt) {
        fail("SCENARIO_INVALID_TARGET", "Pinned base Run must be a canonical run at the exact InvestmentCase, ModelVersion, and worldAt");
      }
      const sealedBase = sealInputSnapshot(base.input_snapshot);
      parentRun = { id: base.id, inputHash: base.input_hash, resultHash: base.result_hash, worldAt: asIso(base.world_at), result: base.result };
      parentBasis = buildBranchParentRef(compiled, sealedBase, base.result, { parentRunId: base.id, modelVersionId: row.id });
      if (scenario) {
        branchBasis = buildBranchParentBasis(compiled, sealedBase, base.result, scenario, {
          parentRunId: base.id,
          modelVersionId: row.id,
          entityId: input.investmentCaseId,
        });
        if (scenario.branchBasis) {
          const declared = scenario.branchBasis;
          if (declared.parentRunId !== parentBasis.parentRunId
            || declared.parentInputHash !== parentBasis.parentInputHash
            || declared.parentResultHash !== parentBasis.parentResultHash
            || declared.modelVersionId !== parentBasis.modelVersionId
            || declared.modelSemanticHash !== parentBasis.modelSemanticHash
            || declared.engineVersion !== parentBasis.engineVersion
            || asIso(declared.worldAt) !== asIso(parentBasis.worldAt)
            || declared.sourceCutDigest !== parentBasis.sourceCutDigest
            || canonicalSerialize(declared.patch) !== canonicalSerialize(branchBasis.patch)) {
            fail("SCENARIO_INVALID_TARGET", "Scenario branchBasis does not match the pinned parent run or typed assumption patches");
          }
        }
      }
      return sealedBase;
    })() : await resolveInputSnapshot(client, ctx.auth.tenantId, row, compiled, worldAt, input.explicitInputs ?? {},derivedInputs);
    await assertEvidenceSnapshotCurrent(ctx,baseSnapshot,client);
    const applied = applyScenario(compiled, baseSnapshot, scenario, parentBasis);
    return {
      row, compiled, baseSnapshot, effectiveSnapshot: applied.snapshot, scenario, scenarioSemanticHash: applied.scenarioSemanticHash,
      ...(parentRun ? { parentRun, parentBasis } : {}),
      ...(branchBasis ? { branchBasis } : {}),
    };
  }, { readOnly: true });
  await verifyCommitteeEbitdaScenario(ctx, input.investmentCaseId, input.modelVersionId, prepared.scenario);
  return prepared;
}

export async function persistPreparedUnderwritingRun(ctx: PeMutationContext, original: {
  prepared: PreparedRun;
  result: UnderwritingRunResult;
  idempotencyKey: string;
  scenarioId?: string;
  workId?: string;
}): Promise<{ id: string; replayed: boolean; result: UnderwritingRunResult; inputSnapshot: UnderwritingInputSnapshot }> {
  const input={...original,result:sealConfidentialRunResult(original.prepared.effectiveSnapshot,original.result)};
  assertPeText(input.idempotencyKey, "underwriting idempotencyKey");
  if (input.idempotencyKey.length > 240) fail("MODEL_SCHEMA_INVALID", "Underwriting idempotency key exceeds 240 characters");
  if (input.workId) assertPeUuid(input.workId, "workId");
  await verifyCommitteeEbitdaScenario(ctx, input.prepared.row.investment_case_id, input.prepared.row.id, input.prepared.scenario);
  if (input.result.engineVersion !== UNDERWRITING_ENGINE_VERSION
    || input.result.modelSemanticHash !== input.prepared.compiled.semanticHash
    || input.result.inputSemanticHash !== input.prepared.effectiveSnapshot.semanticHash
    || runResultHash(input.result) !== input.result.resultSemanticHash) {
    fail("RESULT_SEMANTIC_HASH_MISMATCH", "Prepared Run result does not match its exact engine/model/input identity");
  }
  return peTransaction(ctx, async (db, client) => {
    await assertEvidenceSnapshotCurrent(ctx,input.prepared.effectiveSnapshot,client,true);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 4260))", [
      underwritingRunLockKey(ctx.auth.tenantId, input.idempotencyKey),
    ]);
    const existing = (await client.query<{ id: string; investment_case_id: string; model_version_id: string; world_at: Date; input_hash: string; result_hash: string; result: UnderwritingRunResult; input_snapshot: UnderwritingInputSnapshot }>(
      `SELECT id::text,investment_case_id::text,model_version_id::text,world_at,input_hash,result_hash,result,input_snapshot
         FROM finnor_os.underwriting_runs WHERE tenant_id=$1 AND idempotency_key=$2`,
      [ctx.auth.tenantId, input.idempotencyKey],
    )).rows[0];
    if (existing) {
      await assertStoredRunIntegrity(ctx.auth.tenantId, existing,ctx,client);
      const matches = existing.investment_case_id === input.prepared.row.investment_case_id
        && existing.model_version_id === input.prepared.row.id
        && asIso(existing.world_at) === input.prepared.effectiveSnapshot.worldAt
        && existing.input_hash === input.prepared.effectiveSnapshot.semanticHash
        && existing.result.resultSemanticHash === input.result.resultSemanticHash;
      if (!matches) fail("IDEMPOTENCY_CONFLICT", "Idempotency key is already bound to a different underwriting execution");
      return { id: existing.id, replayed: true, result: existing.result, inputSnapshot: existing.input_snapshot };
    }
    const id = randomUUID();
    await client.query(
      `INSERT INTO finnor_os.underwriting_runs(
         id,tenant_id,investment_case_id,model_version_id,scenario_id,work_id,world_at,engine_version,model_semantic_hash,
         input_hash,input_snapshot,result_hash,result,status,validity,failure_code,idempotency_key,created_by
       ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13::jsonb,$14,$15,$16,$17,$18)`,
      [id, ctx.auth.tenantId, input.prepared.row.investment_case_id, input.prepared.row.id, input.scenarioId ?? null, input.workId ?? null,
        input.prepared.effectiveSnapshot.worldAt, UNDERWRITING_ENGINE_VERSION, input.prepared.compiled.semanticHash,
        input.prepared.effectiveSnapshot.semanticHash, JSON.stringify(input.prepared.effectiveSnapshot), input.result.resultSemanticHash,
        JSON.stringify(input.result), input.result.status, input.result.validity, input.result.failure?.code ?? null, input.idempotencyKey, createdBy(ctx)],
    );
    await bindPrimaryConsumerDependencies(ctx,client,id,input.prepared.effectiveSnapshot);
    await recordBusinessEvent(db, underwritingRunEvent(
      ctx.auth.tenantId, input.prepared.row.investment_case_id, input.prepared.row.id, id, input.result,
      hasConfidentialSnapshot(input.prepared.effectiveSnapshot), input.scenarioId,
    ));
    return { id, replayed: false, result: input.result, inputSnapshot: input.prepared.effectiveSnapshot };
  });
}

export async function createUnderwritingRun(ctx: PeMutationContext, input: CreateUnderwritingRunInput) {
  const started = Date.now();
  const prepared = await prepareUnderwritingRun(ctx, input);
  let executionProof: Readonly<BranchExecutionProof> | undefined;
  let result: Readonly<UnderwritingRunResult>;
  if (prepared.parentRun) {
    const branchExec = executeUnderwritingBranchIncremental(
      prepared.compiled,
      prepared.baseSnapshot,
      prepared.parentRun.result,
      prepared.scenario,
      { parentRunId: prepared.parentRun.id, parentBasis: prepared.parentBasis },
    );
    result = branchExec.result;
    executionProof = branchExec.proof;
  } else {
    result = executeUnderwritingModel(prepared.compiled, prepared.baseSnapshot, prepared.scenario);
  }
  if (result.inputSemanticHash !== prepared.effectiveSnapshot.semanticHash) {
    recordUnderwritingMetric({ tenantId: ctx.auth.tenantId, investmentCaseId: input.investmentCaseId, modelVersionId: input.modelVersionId }, "underwriting_result_hash_mismatches", 1, "count");
    fail("RESULT_SEMANTIC_HASH_MISMATCH", "Execution result references a different InputSnapshot hash");
  }
  const persisted = await persistPreparedUnderwritingRun(ctx, { prepared, result, idempotencyKey: input.idempotencyKey, scenarioId: input.scenarioId, workId: input.workId });
  const enriched = {
    ...persisted,
    ...(executionProof ? { executionProof } : {}),
    ...(prepared.branchBasis ? { branchBasis: prepared.branchBasis } : {}),
  };
  if(hasConfidentialSnapshot(prepared.effectiveSnapshot))return enriched;
  const metricContext = { tenantId: ctx.auth.tenantId, investmentCaseId: input.investmentCaseId, modelVersionId: input.modelVersionId, runId: persisted.id };
  recordUnderwritingMetric(metricContext, "underwriting_runs_total", 1, "count");
  recordUnderwritingMetric(metricContext, "underwriting_run_latency", Date.now() - started, "milliseconds");
  recordUnderwritingMetric(metricContext, "underwriting_solver_iterations", result.solverDiagnostics.reduce((sum, row) => sum + row.iterations, 0), "count");
  if (result.status === "FAILED") {
    recordUnderwritingMetric(metricContext, "underwriting_run_failures", 1, "count");
    if (result.failure?.code === "MISSING_REQUIRED_INPUT" || result.failure?.code === "UNKNOWN_INPUT") recordUnderwritingMetric(metricContext, "underwriting_missing_inputs", 1, "count");
    if (result.failure?.code === "CONFLICTING_INPUT") recordUnderwritingMetric(metricContext, "underwriting_conflicting_inputs", 1, "count");
    if (result.failure?.code === "STALE_INPUT") recordUnderwritingMetric(metricContext, "underwriting_stale_inputs", 1, "count");
    if (result.failure?.code === "NON_CONVERGENT") recordUnderwritingMetric(metricContext, "underwriting_solver_nonconvergence", 1, "count");
  }
  if (result.validity === "INVALID") recordUnderwritingMetric(metricContext, "underwriting_invalid_runs", 1, "count");
  return enriched;
}

export async function getUnderwritingRun(ctx: PeMutationContext, runId: string): Promise<Record<string, unknown>> {
  assertPeUuid(runId, "runId");
  return peTransaction(ctx, async (_db, client) => {
    const row = (await client.query<StoredRunIntegrity & Record<string, unknown>>("SELECT * FROM finnor_os.underwriting_runs WHERE tenant_id=$1 AND id=$2", [ctx.auth.tenantId, runId])).rows[0];
    if (!row) throw new PeDomainError("PE_ENTITY_NOT_FOUND", "Underwriting Run was not found in the authenticated tenant");
    await assertStoredRunIntegrity(ctx.auth.tenantId, row,ctx,client);
    return recordShape(row);
  }, { readOnly: true });
}

export async function assertCommitteeMemoRunsCurrent(ctx: PeMutationContext, input: {
  investmentCaseId: string;
  runIds: readonly string[];
}, client: PeClient): Promise<void> {
  const { rows } = await client.query<StoredRunIntegrity>(
    `SELECT id, input_hash, input_snapshot, result_hash, result
       FROM finnor_os.underwriting_runs
      WHERE tenant_id=$1 AND investment_case_id=$2 AND id=ANY($3::uuid[])
        AND status='SUCCEEDED' AND validity='VALID'`,
    [ctx.auth.tenantId, input.investmentCaseId, input.runIds],
  );
  if (rows.length !== input.runIds.length) throw new PeDomainError("PE_ENTITY_NOT_FOUND", "Committee memo run is unavailable");
  for (const row of rows) await assertStoredRunIntegrity(ctx.auth.tenantId, row, ctx, client);
}

type CommitteeMemoScope = {
  icCaseId: string;
  workId: string;
  investmentCaseId: string;
};

type CommitteeMemoRun = StoredRunIntegrity & {
  model_version_id: string;
  world_at: Date;
  definition: UnderwritingScenario;
  scenario_hash: string;
};

const committeeMemoMismatch = () => new PeDomainError("IC_MEMO_ALTERNATIVES_CONFLICT",
  "Select verified alternatives from this Work that cover the same current Committee EBITDA disagreement and base model");

async function verifiedCommitteeMemoRuns(client: PeClient, tenantId: string, scope: CommitteeMemoScope, runIds?: readonly string[]) {
  return (await client.query<CommitteeMemoRun>(
      `SELECT run.*, scenario.definition, scenario.semantic_hash AS scenario_hash
         FROM finnor_os.underwriting_runs run
         JOIN finnor_os.underwriting_scenarios scenario
           ON scenario.tenant_id=run.tenant_id AND scenario.id=run.scenario_id
          AND scenario.model_version_id=run.model_version_id AND scenario.investment_case_id=run.investment_case_id
         JOIN finnor_os.business_effects effect
           ON effect.tenant_id=run.tenant_id AND effect.domain_action_id::text=run.idempotency_key
          AND effect.status='verified' AND effect.effect->'operation'->>'name'='create_underwriting_run'
          AND effect.verification->>'state'='verified' AND effect.verification->'observed'->>'id'=run.id::text
          AND effect.verification->'observed'->>'inputHash'=run.input_hash
          AND effect.verification->'observed'->>'resultHash'=run.result_hash
        WHERE run.tenant_id=$1 AND run.work_id=$2 AND run.investment_case_id=$3
          AND scenario.definition->'committeeEbitdaBasis'->>'icCaseId'=$4
          AND ($5::uuid[] IS NULL OR run.id=ANY($5::uuid[])) AND run.status='SUCCEEDED' AND run.validity='VALID'
        ORDER BY run.id LIMIT 49`,
      [tenantId, scope.workId, scope.investmentCaseId, scope.icCaseId, runIds ?? null],
  )).rows;
}

export async function readCommitteeMemoAlternatives(ctx: PeMutationContext, input: CommitteeMemoScope & {
  runIds: readonly string[];
  financial: Awaited<ReturnType<typeof reviewFinancialDocuments>>;
}) {
  const rows = await peTransaction(ctx, async (_db, client) => {
    const rows = await verifiedCommitteeMemoRuns(client, ctx.auth.tenantId, input, input.runIds);
    if (rows.length !== input.runIds.length) throw committeeMemoMismatch();
    for (const row of rows) await assertStoredRunIntegrity(ctx.auth.tenantId, row, ctx, client);
    return rows;
  }, { readOnly: true });
  return summarizeCommitteeMemoAlternatives(rows, input);
}

function summarizeCommitteeMemoAlternatives(rows: CommitteeMemoRun[], input: {
  icCaseId: string;
  financial: Awaited<ReturnType<typeof reviewFinancialDocuments>>;
}) {
  const first = rows[0];
  const base = first?.definition.committeeEbitdaBasis;
  const multiple = first?.input_snapshot.values["entry.multiple"]?.value;
  if (!first || !base || typeof multiple !== "string" || rows.length < 2 || rows.length > 6) throw committeeMemoMismatch();
  const snapshotWithoutEbitda = (snapshot: UnderwritingInputSnapshot) => {
    const { "entry.metric_value": _ebitda, ...rest } = snapshot.values;
    return canonicalSerialize(rest);
  };
  const commonInputs = snapshotWithoutEbitda(first.input_snapshot);
  const alternatives = rows.map(row => {
    const basis = row.definition.committeeEbitdaBasis;
    const ebitda = row.input_snapshot.values["entry.metric_value"];
    if (!basis || basis.icCaseId !== input.icCaseId || basis.reviewDigest !== input.financial.digest
      || basis.baseRunId !== base.baseRunId || basis.periodEnd !== base.periodEnd
      || row.model_version_id !== first.model_version_id || asIso(row.world_at) !== asIso(first.world_at)
      || scenarioHash(row.definition) !== row.scenario_hash || snapshotWithoutEbitda(row.input_snapshot) !== commonInputs
      || ebitda?.truthClass !== "SCENARIO_OVERRIDE" || ebitda.status !== "KNOWN" || typeof ebitda.value !== "string") throw committeeMemoMismatch();
    return { row, basis, ebitda: ebitda.value, currency: ebitda.currency };
  });
  const finding = input.financial.review.findings.find(item => item.metric.toUpperCase() === "EBITDA" && item.frequency === "annual"
    && item.periodEnd.slice(0, 10) === base.periodEnd && item.assertions.length === alternatives.length
    && new Set(alternatives.map(item => item.basis.documentVersionId)).size === alternatives.length
    && alternatives.every(({ basis, ebitda, currency }) => item.currency === currency && item.assertions.some(assertion =>
      assertion.source.versionId === basis.documentVersionId && assertion.source.documentId === basis.documentId
      && assertion.source.sha256 === basis.byteSha256 && documentSourceLocation(assertion.source.anchor) === basis.location
      && cmp(assertion.value, ebitda) === 0)));
  if (!finding?.currency) throw committeeMemoMismatch();
  const currency = finding.currency;
  return {
    baseRunId: base.baseRunId, multiple, currency, periodEnd: base.periodEnd,
    alternatives: alternatives.map(({ row, basis, ebitda }) => {
      const amount = (nodeId: string) => {
        const output = row.result.outputs[nodeId];
        if (typeof output?.value !== "string" || output.currency !== currency) throw committeeMemoMismatch();
        return output.value;
      };
      const source = finding.assertions.find(assertion => assertion.source.versionId === basis.documentVersionId)?.source;
      if (!source) throw committeeMemoMismatch();
      return {
        runId: row.id, sourceTitle: source.title, documentVersionId: source.versionId, location: basis.location, ebitda,
        enterpriseValue: amount("output.transaction.entry_enterprise_value"),
        purchaseEquity: amount("output.transaction.purchase_equity_value"),
        sponsorEquity: amount("output.sources_uses.sponsor_equity"),
      };
    }).sort((left, right) => cmp(right.ebitda, left.ebitda)),
  };
}

export async function discoverCommitteeMemoAlternativeRunIds(ctx: PeMutationContext, scope: CommitteeMemoScope & { dealId: string }) {
  const rows = await peTransaction(ctx, (_db, client) => verifiedCommitteeMemoRuns(client, ctx.auth.tenantId, scope), { readOnly: true });
  if (rows.length < 2) return undefined;
  if (rows.length === 49) throw committeeMemoMismatch();
  const financial = await reviewFinancialDocuments(ctx, { entityType: "pe_deal", entityId: scope.dealId }, undefined, scope.icCaseId);
  const groups = new Map<string, CommitteeMemoRun[]>();
  for (const row of rows) {
    const basis = row.definition.committeeEbitdaBasis;
    if (!basis || basis.reviewDigest !== financial.digest) continue;
    const key = JSON.stringify([basis.baseRunId, basis.periodEnd, row.model_version_id, asIso(row.world_at)]);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  let runIds: string[] | undefined;
  for (const group of groups.values()) {
    let comparison;
    try {
      comparison = summarizeCommitteeMemoAlternatives(group, { ...scope, financial });
    } catch (error) {
      if (error instanceof PeDomainError && error.code === "IC_MEMO_ALTERNATIVES_CONFLICT") continue;
      throw error;
    }
    if (runIds) throw committeeMemoMismatch();
    runIds = comparison.alternatives.map(alternative => alternative.runId);
  }
  if (!runIds) return undefined;
  await readCommitteeMemoAlternatives(ctx, { ...scope, financial, runIds });
  return runIds;
}

export async function getUnderwritingSensitivity(
  ctx: PeMutationContext, sensitivityId: string, view: "proof" | "grid" = "proof",
): Promise<Record<string, unknown>> {
  assertPeUuid(sensitivityId, "sensitivityId");
  return peTransaction(ctx, async (_db, client) => {
    const sensitivity = (await client.query<{ definition: SensitivityDefinition; cell_count: number }>(
      "SELECT * FROM finnor_os.underwriting_sensitivities WHERE tenant_id=$1 AND id=$2",
      [ctx.auth.tenantId, sensitivityId],
    )).rows[0];
    if (!sensitivity) throw new PeDomainError("PE_ENTITY_NOT_FOUND", "Underwriting Sensitivity was not found in the authenticated tenant");
    const cells = await client.query<StoredRunIntegrity & Record<string, unknown>>(
      `SELECT cell.row_index,cell.column_index,cell.coordinates,cell.run_id::text,
              run.id::text,run.status run_status,run.validity run_validity,run.input_hash,run.input_snapshot,run.result_hash,run.result
         FROM finnor_os.underwriting_sensitivity_cells cell
         JOIN finnor_os.underwriting_runs run ON run.tenant_id=cell.tenant_id AND run.id=cell.run_id
        WHERE cell.tenant_id=$1 AND cell.sensitivity_id=$2
        ORDER BY cell.row_index,cell.column_index`,
      [ctx.auth.tenantId, sensitivityId],
    );
    const items = [];
    for (const cell of cells.rows) {
      await assertStoredRunIntegrity(ctx.auth.tenantId, cell, ctx, client);
      if (view === "proof") {
        items.push(recordShape(cell));
      } else {
        const { input_snapshot, result, ...coordinates } = cell;
        const outputs = Object.fromEntries(sensitivity.definition.outputNodeIds.flatMap((id) =>
          result.outputs[id] ? [[id, result.outputs[id]]] : []));
        items.push({
          ...recordShape(coordinates),
          result: {
            engineVersion: result.engineVersion, modelSemanticHash: result.modelSemanticHash,
            inputSemanticHash: result.inputSemanticHash, scenarioSemanticHash: result.scenarioSemanticHash,
            resultSemanticHash: result.resultSemanticHash, outputs,
            ...(result.failure ? { failure: result.failure } : {}),
          },
        });
      }
    }
    return { ...recordShape(sensitivity), cells: items, complete: items.length === Number(sensitivity.cell_count) };
  }, { readOnly: true });
}

export async function getUnderwritingAffectedNodes(ctx: PeMutationContext, modelVersionId: string, nodeId: string): Promise<Record<string, unknown>> {
  assertPeUuid(modelVersionId, "modelVersionId");
  assertPeText(nodeId, "nodeId");
  return peTransaction(ctx, async (_db, client) => {
    const { row, compiled } = await loadModelVersion(client, ctx.auth.tenantId, modelVersionId);
    if (!compiled.nodeById[nodeId]) fail("MISSING_DEPENDENCY", "Affected-node source is not in the exact ModelVersion", { nodeId });
    return { modelVersionId: row.id, modelSemanticHash: compiled.semanticHash, sourceNodeId: nodeId, affectedNodeIds: affectedNodes(compiled, [nodeId]) };
  }, { readOnly: true });
}

export async function compareUnderwritingModelVersions(ctx: PeMutationContext, leftModelVersionId: string, rightModelVersionId: string): Promise<Record<string, unknown>> {
  assertPeUuid(leftModelVersionId, "leftModelVersionId");
  assertPeUuid(rightModelVersionId, "rightModelVersionId");
  return peTransaction(ctx, async (_db, client) => {
    const [left, right] = await Promise.all([
      loadModelVersion(client, ctx.auth.tenantId, leftModelVersionId),
      loadModelVersion(client, ctx.auth.tenantId, rightModelVersionId),
    ]);
    return {
      leftModelVersionId,
      rightModelVersionId,
      investmentCaseChanged: left.row.investment_case_id !== right.row.investment_case_id,
      ...diffModels(left.row.model_definition, right.row.model_definition),
    };
  }, { readOnly: true });
}

function recursiveDependencies(model: CompiledUnderwritingModel, nodeId: string): Set<string> {
  const visited = new Set<string>();
  const visit = (id: string) => {
    for (const dependency of model.dependencyGraph[id] ?? []) {
      if (visited.has(dependency)) continue;
      visited.add(dependency);
      visit(dependency);
    }
  };
  visit(nodeId);
  return visited;
}

export async function compareUnderwritingRuns(ctx: PeMutationContext, leftRunId: string, rightRunId: string): Promise<Record<string, unknown>> {
  assertPeUuid(leftRunId, "leftRunId");
  assertPeUuid(rightRunId, "rightRunId");
  return peTransaction(ctx, async (_db, client) => {
    type ComparedRun = StoredRunIntegrity & {
      model_version_id: string;
      model_semantic_hash: string;
      scenario_id: string | null;
      engine_version: string;
      world_at: Date;
    };
    const rows = await client.query<ComparedRun>(
      `SELECT id::text,model_version_id::text,scenario_id::text,engine_version,model_semantic_hash,world_at,input_hash,input_snapshot,result_hash,result
         FROM finnor_os.underwriting_runs WHERE tenant_id=$1 AND id=ANY($2::uuid[])`,
      [ctx.auth.tenantId, [leftRunId, rightRunId]],
    );
    const left = rows.rows.find((row) => row.id === leftRunId);
    const right = rows.rows.find((row) => row.id === rightRunId);
    if (!left || !right) throw new PeDomainError("PE_ENTITY_NOT_FOUND", "One or both Underwriting Runs were not found in the authenticated tenant");
    for (const run of [left, right]) await assertStoredRunIntegrity(ctx.auth.tenantId, run,ctx,client);
    const changedInputs: Record<string, { left: unknown; right: unknown }> = {};
    for (const nodeId of [...new Set([...Object.keys(left.input_snapshot.values), ...Object.keys(right.input_snapshot.values)])].sort()) {
      const before = left.input_snapshot.values[nodeId] ?? null;
      const after = right.input_snapshot.values[nodeId] ?? null;
      if (canonicalSerialize(before) !== canonicalSerialize(after)) changedInputs[nodeId] = { left: before, right: after };
    }
    const inputChangesByKind = classifyInputChanges(left.input_snapshot, right.input_snapshot);
    const resultDiff = diffRuns(left.result, right.result);
    let causalChangedInputsByOutput: Record<string, string[]> = {};
    let formulaDiff: Readonly<ModelDiff> | null = null;
    let interactionAnalysis: Readonly<ScenarioInteractionAnalysis> | null = null;
    if (left.model_version_id === right.model_version_id) {
      const { row: modelRow, compiled } = await loadModelVersion(client, ctx.auth.tenantId, left.model_version_id);
      const changedIds = new Set(Object.keys(changedInputs));
      causalChangedInputsByOutput = Object.fromEntries(Object.keys(resultDiff.changedOutputs).map((outputId) => [
        outputId,
        [...recursiveDependencies(compiled, outputId)].filter((id) => changedIds.has(id)).sort(),
      ]));
      const leftIsRightParentBase = left.scenario_id === null
        && (!right.input_snapshot.parentBasis || right.input_snapshot.parentBasis.parentRunId === leftRunId);
      if (right.scenario_id && leftIsRightParentBase && left.result.status === "SUCCEEDED" && !inputChangesByKind.sourceCutChanged) {
        const rightScenario = await loadScenario(client, ctx.auth.tenantId, right.scenario_id, modelRow);
        if (rightScenario && rightScenario.overrides.length > 0) {
          interactionAnalysis = analyzeScenarioInteractions(compiled, left.input_snapshot, left.result, rightScenario);
        }
      }
    } else {
      const leftModel = await loadModelVersion(client, ctx.auth.tenantId, left.model_version_id);
      const rightModel = await loadModelVersion(client, ctx.auth.tenantId, right.model_version_id);
      formulaDiff = diffModels(leftModel.row.model_definition, rightModel.row.model_definition);
    }
    const projectionBindings = await client.query<{ run_id: string; binding_ids: string[] }>(
      `SELECT run_id::text,binding_ids FROM finnor_os.underwriting_artifact_projections
        WHERE tenant_id=$1 AND run_id=ANY($2::uuid[]) AND status='SUCCEEDED' ORDER BY run_id,created_at,id`,
      [ctx.auth.tenantId, [leftRunId, rightRunId]],
    );
    const bindingIds = (runId: string) => [...new Set(projectionBindings.rows
      .filter((row) => row.run_id === runId)
      .flatMap((row) => row.binding_ids))].sort();
    const leftBindingIds = bindingIds(leftRunId);
    const rightBindingIds = bindingIds(rightRunId);
    const artifactBindingChanged = canonicalSerialize(leftBindingIds) !== canonicalSerialize(rightBindingIds);
    const parentBasis = right.input_snapshot.parentBasis ?? null;
    const isolatedAssumptionComparison = left.model_version_id === right.model_version_id
      && left.model_semantic_hash === right.model_semantic_hash
      && left.engine_version === right.engine_version
      && !artifactBindingChanged
      && !inputChangesByKind.sourceCutChanged
      && inputChangesByKind.assumptionChangedIds.length > 0;
    return {
      leftRunId,
      rightRunId,
      modelVersionChanged: left.model_version_id !== right.model_version_id,
      modelSemanticHashChanged: left.model_semantic_hash !== right.model_semantic_hash,
      engineVersionChanged: left.engine_version !== right.engine_version,
      scenarioIdentityChanged: left.scenario_id !== right.scenario_id,
      worldAtChanged: asIso(left.world_at) !== asIso(right.world_at),
      sourceCutChanged: inputChangesByKind.sourceCutChanged,
      isolatedAssumptionComparison,
      artifactBindingChanged,
      artifactBindingIds: { left: leftBindingIds, right: rightBindingIds },
      parentReference: {
        explicitParentRunId: parentBasis?.parentRunId ?? null,
        matchesLeftParent: parentBasis?.parentRunId === leftRunId,
        parentBasis,
      },
      formulaDiff,
      changedInputs,
      inputChangesByKind,
      causalAttribution: left.model_version_id === right.model_version_id ? "DEPENDENCY_GRAPH" : "MODEL_CHANGED",
      causalChangedInputsByOutput,
      interactionAnalysis,
      ...resultDiff,
    };
  }, { readOnly: true });
}

export async function verifyRecurringUnderwritingCut(ctx: PeMutationContext, input: {
  baselineRunId: string;
  sourceRunId: string;
  investmentCaseId: string;
  modelId: string;
  sourceModelVersionId: string;
  sourceInputHash: string;
}) {
  return peTransaction(ctx, async (_db, client) => {
    const rows = await client.query<StoredRunIntegrity & { model_version_id: string; model_semantic_hash: string }>(
      `SELECT id::text,model_version_id::text,model_semantic_hash,input_hash,input_snapshot,result_hash,result
       FROM finnor_os.underwriting_runs WHERE tenant_id=$1 AND investment_case_id=$2
         AND id=ANY($3::uuid[]) AND scenario_id IS NULL AND status='SUCCEEDED' AND validity='VALID'`,
      [ctx.auth.tenantId, input.investmentCaseId, [input.baselineRunId, input.sourceRunId]],
    );
    const baseline = rows.rows.find(row => row.id === input.baselineRunId);
    const source = rows.rows.find(row => row.id === input.sourceRunId);
    if (!baseline || !source || source.model_version_id !== input.sourceModelVersionId || source.input_hash !== input.sourceInputHash
        || [baseline, source].some(row => hasConfidentialSnapshot(row.input_snapshot))) return null;
    const models = [];
    for (const run of [baseline, source]) {
      const { row, compiled } = await loadModelVersion(client, ctx.auth.tenantId, run.model_version_id);
      if (row.model_id !== input.modelId || row.semantic_hash !== run.model_semantic_hash
          || inputSnapshotHash(run.input_snapshot) !== run.input_hash || run.input_snapshot.semanticHash !== run.input_hash
          || runResultHash(run.result) !== run.result_hash || run.result.resultSemanticHash !== run.result_hash) return null;
      const replay = executeUnderwritingModel(compiled, run.input_snapshot);
      if (replay.status !== "SUCCEEDED" || replay.validity !== "VALID" || replay.resultSemanticHash !== run.result_hash) return null;
      models.push(row.model_definition);
    }
    await assertEvidenceSnapshotCurrent(ctx, baseline.input_snapshot, client, false, { allowHistoricalCitedEntry: true });
    await assertEvidenceSnapshotCurrent(ctx, source.input_snapshot, client);
    const difference = diffRuns(baseline.result, source.result);
    return {
      verifier: "underwriting_replay_v1",
      ...input,
      baselineResultHash: baseline.result_hash,
      sourceResultHash: source.result_hash,
      comparisonHash: difference.semanticHash,
      changedOutputs: Object.keys(difference.changedOutputs),
      changedChecks: difference.changedChecks,
      changedCalculations: diffModels(models[0]!, models[1]!).calculationChangedNodeIds,
    };
  }, { readOnly: true }).catch(error => {
    if (error instanceof UnderwritingError) return null;
    throw error;
  });
}

export async function assertRecurringUnderwritingEvidenceCurrentTx(
  ctx: PeMutationContext, binding: { baselineRunId: string; sourceRunId: string }, client: PeClient,
): Promise<void> {
  const runIds = [binding.baselineRunId, binding.sourceRunId];
  const { rows } = await client.query<{ id: string; input_snapshot: UnderwritingInputSnapshot }>(
    `SELECT id::text,input_snapshot FROM finnor_os.underwriting_runs WHERE tenant_id=$1 AND id=ANY($2::uuid[]) ORDER BY id`,
    [ctx.auth.tenantId, runIds],
  );
  if (rows.length !== new Set(runIds).size) throw new PeDomainError("PE_ENTITY_NOT_FOUND", "A bound underwriting run was not found");
  for (const run of rows) await assertEvidenceSnapshotCurrent(ctx, run.input_snapshot, client, true, {
    allowHistoricalCitedEntry: run.id !== binding.sourceRunId,
  });
}

export async function explainUnderwritingOutput(ctx: PeMutationContext, runId: string, outputNodeId: string) {
  assertPeUuid(runId, "runId");
  assertPeText(outputNodeId, "outputNodeId");
  return peTransaction(ctx, async (_db, client) => {
    const run = (await client.query<StoredRunIntegrity & { model_version_id: string }>(
      "SELECT id::text,model_version_id::text,input_hash,input_snapshot,result_hash,result FROM finnor_os.underwriting_runs WHERE tenant_id=$1 AND id=$2",
      [ctx.auth.tenantId, runId],
    )).rows[0];
    if (!run) throw new PeDomainError("PE_ENTITY_NOT_FOUND", "Underwriting Run was not found in the authenticated tenant");
    await assertStoredRunIntegrity(ctx.auth.tenantId, run,ctx,client);
    const { compiled } = await loadModelVersion(client, ctx.auth.tenantId, run.model_version_id);
    return explainOutput(compiled, run.input_snapshot, run.result, outputNodeId);
  }, { readOnly: true });
}

export async function listUnderwritingWorkspace(
  ctx: PeMutationContext, investmentCaseId: string, view: "all" | "canvas" = "all",
): Promise<Record<string, unknown>> {
  assertPeUuid(investmentCaseId, "investmentCaseId");
  return peTransaction(ctx, async (_db, client) => {
    const investmentCase = (await client.query(
      `SELECT id::text,deal_id::text,title,summary,state,version,created_at,updated_at
         FROM finnor_os.pe_investment_cases WHERE tenant_id=$1 AND id=$2`,
      [ctx.auth.tenantId, investmentCaseId],
    )).rows[0];
    if (!investmentCase) throw new PeDomainError("PE_ENTITY_NOT_FOUND", "InvestmentCase was not found in the authenticated tenant");
    // node-postgres serializes one protocol stream per Client. Issuing Promise.all
    // queries on this transaction client is not parallelism; pg 9 rejects it. Keep
    // the workspace read deterministic and compatible by awaiting each bounded read.
    const models = await client.query("SELECT * FROM finnor_os.underwriting_models WHERE tenant_id=$1 AND investment_case_id=$2 ORDER BY created_at,id LIMIT 100", [ctx.auth.tenantId, investmentCaseId]);
    const versions = await client.query("SELECT id,model_id,version_key,semantic_hash,schema_version,financial_convention_version,minimum_engine_version,parent_version_id,created_by,created_at FROM finnor_os.underwriting_model_versions WHERE tenant_id=$1 AND investment_case_id=$2 ORDER BY created_at DESC,id LIMIT 200", [ctx.auth.tenantId, investmentCaseId]);
    const inputBindings = await client.query("SELECT model_version_id,input_node_id,source_kind,assumption_id,evidence_version_id,document_id,document_version_id,anchor_id,anchor_hash,value_path,value_selector,stale_after_days,created_at FROM finnor_os.underwriting_model_input_bindings WHERE tenant_id=$1 AND investment_case_id=$2 ORDER BY model_version_id,input_node_id LIMIT 10000", [ctx.auth.tenantId, investmentCaseId]);
    const scenarios = await client.query<{ definition: UnderwritingScenario }>("SELECT * FROM finnor_os.underwriting_scenarios WHERE tenant_id=$1 AND investment_case_id=$2 ORDER BY created_at DESC,id LIMIT 200", [ctx.auth.tenantId, investmentCaseId]);
    const runs = await client.query(`SELECT run.id,run.model_version_id,run.scenario_id,run.work_id,run.world_at,run.computed_at,
        run.engine_version,run.model_semantic_hash,run.input_hash,run.input_snapshot,run.result_hash,
        run.status,run.validity,run.failure_code,run.idempotency_key,run.created_by,run.result,
        EXISTS (SELECT 1 FROM finnor_os.underwriting_sensitivity_cells cell
                 WHERE cell.tenant_id=run.tenant_id AND cell.run_id=run.id) AS sensitivity_cell
      FROM finnor_os.underwriting_runs run
      WHERE run.tenant_id=$1 AND run.investment_case_id=$2
        AND ($3::boolean = false OR NOT EXISTS (
          SELECT 1 FROM finnor_os.underwriting_sensitivity_cells cell WHERE cell.tenant_id=run.tenant_id AND cell.run_id=run.id
        ))
      ORDER BY run.computed_at DESC,run.id LIMIT 200`, [ctx.auth.tenantId, investmentCaseId, view === "canvas"]);
    const sensitivities = await client.query("SELECT * FROM finnor_os.underwriting_sensitivities WHERE tenant_id=$1 AND investment_case_id=$2 ORDER BY created_at DESC,id LIMIT 100", [ctx.auth.tenantId, investmentCaseId]);
    const bindings = await client.query("SELECT * FROM finnor_os.underwriting_artifact_bindings WHERE tenant_id=$1 AND investment_case_id=$2 ORDER BY created_at DESC,id LIMIT 200", [ctx.auth.tenantId, investmentCaseId]);
    const projections = await client.query("SELECT * FROM finnor_os.underwriting_artifact_projections WHERE tenant_id=$1 AND investment_case_id=$2 ORDER BY created_at DESC,id LIMIT 200", [ctx.auth.tenantId, investmentCaseId]);
    const visibleRuns:Record<string,unknown>[]=[],invalidatedRuns:Record<string,unknown>[]=[];
    for (const row of runs.rows) {
      try {
        await assertEvidenceSnapshotCurrent(ctx, row.input_snapshot as UnderwritingInputSnapshot, client);
        visibleRuns.push(recordShape(row));
      } catch {
        invalidatedRuns.push({ id: row.id, modelVersionId: row.model_version_id, computedAt: row.computed_at, sensitivityCell: row.sensitivity_cell, status: "INVALIDATED", validity: "INVALID", result: null, inputSnapshot: null, reason: "EVIDENCE_DERIVATION_NOT_CURRENT" });
      }
    }
    const visibleScenarios = [];
    for (const scenario of scenarios.rows) {
      const source = scenario.definition.committeeEbitdaBasis;
      if (source) {
        try {
          await assertCommitteeFinancialSourceCurrent(ctx, investmentCaseId, source, client);
        } catch (error) {
          if (error instanceof PeDomainError && error.code === "PE_ENTITY_NOT_FOUND") continue;
          throw error;
        }
      }
      visibleScenarios.push(recordShape(scenario));
    }
    return {
      investmentCase: recordShape(investmentCase),
      models: models.rows.map(recordShape), modelVersions: versions.rows.map(recordShape), modelInputBindings: inputBindings.rows.map(recordShape), scenarios: visibleScenarios,
      runs: visibleRuns,invalidatedRuns, sensitivities: sensitivities.rows.map(recordShape),
      artifactBindings: bindings.rows.map(recordShape), artifactProjections: projections.rows.map(recordShape),
      complete: true,
    };
  }, { readOnly: true });
}

/** Revalidate the existing owner checks for all derived values that will leave the snapshot.
 * An object-level read grant alone is not a grant over the inputs of an earlier computation. */
export async function authorizeCanvasUnderwritingRead(ctx: PeMutationContext, client: PeClient,
  investmentCaseId: string, workspace: Record<string, unknown>) {
  for (const row of (workspace.runs as Array<{ inputSnapshot: UnderwritingInputSnapshot }>)) {
    await assertEvidenceSnapshotCurrent(ctx, row.inputSnapshot, client);
  }
  for (const row of (workspace.scenarios as Array<{ definition: UnderwritingScenario }>)) {
    const source = row.definition.committeeEbitdaBasis;
    if (source) await assertCommitteeFinancialSourceCurrent(ctx, investmentCaseId, source, client);
  }
}

/** IC can reference an exact run outside the bounded underwriting workspace. Recheck
 * those inputs too. A previously qualified, superseded cited entry may remain historical;
 * that exception never skips role, citation, archive, or other input checks. */
export async function authorizeCanvasIcRun(ctx: PeMutationContext, client: PeClient, ic: IcWorkspaceReadModel) {
  const basis = ic.underwriting;
  if (!basis || basis.run.status !== "SUCCEEDED") return;
  const { rows: [row] } = await client.query<{ input_snapshot: UnderwritingInputSnapshot }>(
    `SELECT input_snapshot FROM finnor_os.underwriting_runs WHERE tenant_id=$1 AND investment_case_id=$2 AND id=$3
       AND model_version_id=$4 AND input_hash=$5 AND result_hash=$6`,
    [ctx.auth.tenantId, ic.investmentCase.id, basis.run.id, basis.run.modelVersionId, basis.run.inputHash, basis.run.resultHash],
  );
  if (!row) throw new PeDomainError("PE_ENTITY_NOT_FOUND", "Exact committee run is no longer available");
  const allowHistoricalCitedEntry = !basis.eligibleUnderPinnedPolicy && basis.checks.length === 0
    && basis.eligibilityBlockers.includes("ENTRY_SOURCE_SUPERSEDED");
  await assertEvidenceSnapshotCurrent(ctx, row.input_snapshot, client, false, { allowHistoricalCitedEntry });
}

export async function listInvestmentCasesForUnderwriting(ctx: PeMutationContext): Promise<Record<string, unknown>> {
  return peTransaction(ctx, async (_db, client) => {
    const rows = await client.query(
      `SELECT investment_case.id::text,investment_case.deal_id::text,investment_case.title,investment_case.summary,
              investment_case.state,investment_case.version,investment_case.updated_at,
              count(DISTINCT model.id)::integer model_count,count(DISTINCT run.id)::integer run_count,
              max(run.computed_at) latest_run_at
         FROM finnor_os.pe_investment_cases investment_case
         LEFT JOIN finnor_os.underwriting_models model ON model.tenant_id=investment_case.tenant_id AND model.investment_case_id=investment_case.id
         LEFT JOIN finnor_os.underwriting_runs run ON run.tenant_id=investment_case.tenant_id AND run.investment_case_id=investment_case.id
        WHERE investment_case.tenant_id=$1
        GROUP BY investment_case.id
        ORDER BY investment_case.updated_at DESC,investment_case.id
        LIMIT 200`,
      [ctx.auth.tenantId],
    );
    return { investmentCases: rows.rows.map(recordShape), complete: true };
  }, { readOnly: true });
}

export { UnderwritingError };

/** Reconstruct the exact workbook-only run cited by the finalized memo.
 * Caller holds the S5, current authority, reviewed-version and IC locks.
 * Never substitute a recent run, or a stale historical vote. */
export async function reviewedSupplierInputsTx(ctx: PeMutationContext, client: PeClient,
  basis: import("./reviewed-rebate-basis").ReviewedRebateBasis) {
  const { rows: [row] } = await client.query<StoredRunIntegrity & {
    work_input_id: string; has_portfolio: boolean; portfolio: unknown; model_version_id: string; model_semantic_hash: string;
    investment_case_id: string; world_at: Date; memo_at: Date; memo_id: string;
    steps: number; actions: number; queries: number; loop_revision: number;
  }>(`SELECT finnor_os.current_work_input_id(ic.tenant_id,l.work_id) work_input_id, m.semantic_checks ? 'reviewedPortfolio' has_portfolio, m.semantic_checks->'reviewedPortfolio' portfolio, m.id memo_id, m.created_at memo_at,
            r.id,r.input_hash,r.input_snapshot,r.result_hash,r.result,r.model_version_id,r.model_semantic_hash,
            r.investment_case_id,r.world_at,l.max_steps-l.step_count steps,l.max_actions-l.action_count actions,
            l.max_queries-l.query_count queries,l.revision loop_revision
       FROM finnor_os.pe_ic_cases ic
       JOIN finnor_os.pe_ic_memos m ON m.tenant_id=ic.tenant_id AND m.id=ic.current_memo_id AND m.ic_case_id=ic.id
       JOIN finnor_os.work_objective_loops l ON l.tenant_id=ic.tenant_id AND l.work_id=$3 AND l.id=$4
       LEFT JOIN finnor_os.underwriting_runs r ON r.tenant_id=ic.tenant_id AND r.investment_case_id=ic.investment_case_id
         AND r.id=ic.primary_underwriting_run_id AND r.id=m.underwriting_run_id AND r.work_id=l.work_id
         AND r.scenario_id IS NULL AND r.status='SUCCEEDED' AND r.validity='VALID'
       WHERE ic.tenant_id=$1 AND ic.id=$2 AND ic.final_decision_id=$5 AND m.document_version_id=$6
         AND m.document_id=$7`,
    [ctx.auth.tenantId,basis.icCaseId,basis.workId,basis.objectiveLoopId,basis.decisionId,basis.versionId,basis.documentId]);
  const stale = () => new PeDomainError("IC_RUN_POLICY_BLOCKED", "Reviewed portfolio evidence is no longer available");
  if (!row) throw stale();
  if (!row.has_portfolio) return null; // The original one-slot profile has no commercial claim.
  if (!row.id || !row.portfolio || row.steps < 0 || row.actions < 0 || row.queries < 0 ||
      hasConfidentialSnapshot(row.input_snapshot) || row.world_at > row.memo_at) throw stale();
  await assertStoredRunIntegrity(ctx.auth.tenantId,row,ctx,client);
  const model = await loadModelVersion(client,ctx.auth.tenantId,row.model_version_id);
  if (model.row.investment_case_id !== row.investment_case_id || model.compiled.semanticHash !== row.model_semantic_hash)
    throw stale();
  const values = Object.values(row.input_snapshot.values);
  if (!values.length || !values.every(v => v.status === "KNOWN" && v.provenance.length === 1 &&
      v.provenance[0]?.kind === "artifact_anchor" && v.provenance[0].id === basis.documentId &&
      v.provenance[0].versionId === basis.versionId && !!v.provenance[0].semanticHash)) throw stale();
  const snapshot = await resolveInputSnapshot(client,ctx.auth.tenantId,model.row,model.compiled,asIso(row.world_at),{});
  const result = executeUnderwritingModel(model.compiled,snapshot);
  if (snapshot.semanticHash !== row.input_hash || result.status !== "SUCCEEDED" || result.validity !== "VALID" ||
      result.resultSemanticHash !== row.result_hash) throw stale();
  return {
    workInputId: row.work_input_id, portfolio: row.portfolio, memoId: row.memo_id, memoAt: row.memo_at.getTime(), runId: row.id,
    inputHash: row.input_hash, resultHash: row.result_hash,
    remaining: { steps: row.steps, actions: row.actions, queries: row.queries, revision: row.loop_revision },
  };
}
