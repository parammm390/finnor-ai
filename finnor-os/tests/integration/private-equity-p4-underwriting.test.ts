import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";
import { OfficePackage } from "@finnor/ooxml";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { closePool, configureTenantVertical, receiveWork } from "@finnor/db";
import { appendEvidenceVersion, createEvidenceSource } from "@finnor/memory";
import {
  applyArtifactPatch,
  bindArtifact,
  createBlankArtifactBytes,
  createDraft,
  ingestArtifact,
  type ArtifactActor,
} from "@finnor/artifacts";
import {
  activateInvestmentCase,
  attachCanonicalDocument,
  attachCanonicalEvidence,
  attachWorkToDealGraph,
  beginIcPreparation,
  compareUnderwritingModelVersions,
  compareUnderwritingRunToArtifact,
  compareUnderwritingRuns,
  createAssumption,
  createDeal,
  createDealRisk,
  createInvestmentCase,
  createIcCase,
  createIcCommitteeConfiguration,
  createUnderwritingArtifactBinding,
  createUnderwritingModel,
  createUnderwritingModelVersion,
  createUnderwritingRun,
  createUnderwritingScenario,
  createUnderwritingSensitivity,
  createWorkstream,
  explainUnderwritingOutput,
  getUnderwritingRun,
  getIcWorkspace,
  getUnderwritingSensitivity,
  listUnderwritingWorkspace,
  markIcReadyForReview,
  persistPreparedUnderwritingRun,
  prepareUnderwritingRun,
  projectUnderwritingOutputs,
  reviseAssumption,
  selectIcMemoVersion,
  selectPrimaryIcUnderwritingRun,
  withdrawIcCase,
  type ExplicitUnderwritingInput,
  type PeMutationContext,
} from "@finnor/private-equity";
import { createDefaultPluginRegistry, FinnorOrchestrator, manageUnderwritingResponsibility, readUnderwritingResponsibilities } from "@finnor/orchestration";
import { configureAgentProfile } from "../../packages/orchestration/src/workforce-runtime";
import { observeCreatedCanonicalEffect } from "../../packages/orchestration/src/compiler";
import type { BusinessEffectSet } from "@finnor/shared-types";
import {
  createStandardLboInputSnapshot,
  createStandardLboModel,
  decimal,
  executeUnderwritingModel,
  mul,
  type StandardLboInputValues,
  type StandardLboModelConfig,
  type UnderwritingRunResult,
} from "@finnor/underwriting";
import { migrate } from "../../packages/db/migrate";
import {
  GOLDEN_UNDERWRITING_CASES,
  type GoldenLboCase,
} from "../underwriting-corpus/golden-cases";
import { driveDurableAction } from "./helpers/durable-action";
import { browserHttpFixture } from "../../scripts/v2/browser-http-fixture.mts";
import { ownedHttp } from "../../scripts/v5/owned-http.mts";
import { canReadCitedEntryCalculationDocument, citedEntryModel, readCitedEntryCalculation, readCitedEntryInputs, runCitedEntryUnderwriting } from "../../packages/private-equity/src/cited-entry-underwriting";
import { assertEvidenceRunTransactionCurrent } from "../../packages/private-equity/src/evidence-execution/consumer";
import { peTransaction } from "../../packages/private-equity/src/repository";
import * as underwritingRepository from "../../packages/private-equity/src/underwriting-repository";

const SUPER_URL = process.env.DATABASE_URL ?? "postgres://finnor:finnor@localhost:5432/finnor";
const APP_URL = SUPER_URL.replace(/\/\/[^@]+@/, "//finnor_app:finnor_app@");
const CORPUS = resolve(import.meta.dirname, "../artifact-corpus/lbo-style.xlsx");
const committeeSources = process.env.FINNOR_IC_MEMO_SOURCE_DIR;
const plannerMemo = process.env.FINNOR_IC_MEMO_PLANNER === "1";
const P4_TABLES = [
  "underwriting_models",
  "underwriting_model_versions",
  "underwriting_model_input_bindings",
  "underwriting_scenarios",
  "underwriting_runs",
  "underwriting_sensitivities",
  "underwriting_sensitivity_cells",
  "underwriting_artifact_bindings",
  "underwriting_artifact_projections",
] as const;

interface PersistedRun {
  id: string;
  replayed: boolean;
  result: UnderwritingRunResult;
  inputSnapshot: import("@finnor/underwriting").UnderwritingInputSnapshot;
}

async function canConnect(url: string): Promise<boolean> {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 2_000 });
  try {
    await client.connect();
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function tenantQuery<T extends pg.QueryResultRow = pg.QueryResultRow>(
  tenantId: string,
  userId: string,
  text: string,
  values: unknown[] = [],
): Promise<pg.QueryResult<T>> {
  const client = new pg.Client({ connectionString: APP_URL });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL search_path=finnor_os,public");
    await client.query(
      "SELECT set_config('app.tenant_id',$1,true),set_config('app.user_id',$2,true)",
      [tenantId, userId],
    );
    const result = await client.query<T>(text, values);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

async function expectRejectedQuery(action: () => Promise<unknown>, pattern: RegExp, label: string): Promise<void> {
  try {
    await action();
  } catch (error) {
    expect(String((error as Error).message), label).toMatch(pattern);
    return;
  }
  throw new Error(`${label} unexpectedly succeeded`);
}

function iso(value: Date): string {
  return value.toISOString();
}

function idOf(value: Record<string, unknown>, key = "id"): string {
  const id = value[key];
  if (typeof id !== "string") throw new Error(`${key} was not returned as an ID`);
  return id;
}

function firstGoldenLbo(): GoldenLboCase {
  const value = GOLDEN_UNDERWRITING_CASES.find((item): item is GoldenLboCase => item.kind === "lbo");
  if (!value) throw new Error("The independent golden LBO corpus is empty");
  return structuredClone(value);
}

function fixtureExplicitInputs(
  config: StandardLboModelConfig,
  values: StandardLboInputValues,
  excluded: ReadonlySet<string>,
): Record<string, ExplicitUnderwritingInput> {
  const snapshot = createStandardLboInputSnapshot(config, values);
  return Object.fromEntries(Object.entries(snapshot.values)
    .filter(([nodeId]) => !excluded.has(nodeId))
    .map(([nodeId, input]) => [nodeId, {
      value: input.value,
      truthClass: "MODEL_PARAMETER" as const,
      status: "KNOWN" as const,
      provenance: [{ kind: "model_parameter" as const, id: nodeId }],
    }]));
}

const available = await canConnect(SUPER_URL);

describe.skipIf(!available)("P4 deterministic PE underwriting persistence and P3 integration", () => {
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const ownerA = randomUUID();
  const ownerB = randomUUID();
  const targetA = committeeSources ? "11111111-1111-4111-8111-111111111111" : randomUUID();
  const targetB = randomUUID();
  const ctxA: PeMutationContext = {
    auth: { tenantId: tenantA, userId: ownerA, employeeId: ownerA, role: "owner" },
    provenance: { sourceSystem: "integration:p4-underwriting", createdBy: ownerA },
  };
  const ctxB: PeMutationContext = {
    auth: { tenantId: tenantB, userId: ownerB, employeeId: ownerB, role: "owner" },
    provenance: { sourceSystem: "integration:p4-underwriting", createdBy: ownerB },
  };
  const actorA: ArtifactActor = { tenantId: tenantA, userId: ownerA, employeeId: ownerA, role: "owner" };
  const policyRevisionId = randomUUID();

  let admin: pg.Client;
  let dealA = "";
  let investmentCaseA = "";
  let investmentCaseB = "";
  let assumptionId = "";
  let replacementAssumptionId = "";
  let evidenceVersionId = "";
  let documentId = "";
  let baseDocumentVersionId = "";
  let projectedDocumentVersionId = "";
  let modelId = "";
  let modelVersionId = "";
  let scenarioId = "";
  let sensitivityId = "";
  let outputBindingId = "";
  let projectionId = "";
  let preSourcesAt = "";
  let knownWorldAt = "";
  let currentWorldAt = "";
  let config: StandardLboModelConfig;
  let values: StandardLboInputValues;
  let explicitInputs: Record<string, ExplicitUnderwritingInput>;
  let baseRun: PersistedRun;
  let noHindsightRun: PersistedRun;
  let scenarioRun: PersistedRun;
  let historicalReplay: PersistedRun;
  let currentRun: PersistedRun;
  let baseReplay: PersistedRun;
  let sensitivity: Record<string, unknown>;
  let comparisonBeforeProjection: Awaited<ReturnType<typeof compareUnderwritingRunToArtifact>>;
  let projection: Record<string, unknown>;
  let projectionReplay: Record<string, unknown>;
  let versionCountBeforeRecoveredProjection = 0;
  let versionCountAfterRecoveredProjection = 0;
  let assumptionHistoryBeforeRevision = 0;
  let runServiceLatencyMs = 0;
  let artifactProjectionLatencyMs = 0;

  beforeAll(async () => {
    process.env.DATABASE_URL = SUPER_URL;
    await migrate(SUPER_URL);
    admin = new pg.Client({ connectionString: SUPER_URL });
    await admin.connect();
    await admin.query("ALTER ROLE finnor_app LOGIN PASSWORD 'finnor_app'");
    await admin.query("SET app.test_vertical_mode = 'explicit'");
    await admin.query(
      `INSERT INTO finnor_os.tenants(id,client_key,name) VALUES
       ($1,$2,'P4 underwriting project A'),($3,$4,'P4 underwriting project B')`,
      [tenantA, `p4-underwriting-a-${randomUUID()}`, tenantB, `p4-underwriting-b-${randomUUID()}`],
    );
    await admin.query(
      `INSERT INTO finnor_os.users(id,tenant_id,email,role,status,display_name) VALUES
       ($1,$2,$3,'owner','active','P4 Owner A'),($4,$5,$6,'owner','active','P4 Owner B')`,
      [ownerA, tenantA, `p4-owner-a-${randomUUID()}@test.invalid`, ownerB, tenantB, `p4-owner-b-${randomUUID()}@test.invalid`],
    );
    await admin.query(
      `INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind) VALUES
       ($1,$2,$3,'P4 Target A','other'),($4,$5,$6,'P4 Target B','other')`,
      [targetA, tenantA, `p4-target-a-${randomUUID()}`, targetB, tenantB, `p4-target-b-${randomUUID()}`],
    );

    process.env.DATABASE_URL = APP_URL;
    await closePool();
    await configureTenantVertical({ tenantId: tenantA, verticalKey: "private_equity", expectedVersion: 0, createdBy: ownerA, sourceSystem: "integration:p4-underwriting" });
    await configureTenantVertical({ tenantId: tenantB, verticalKey: "private_equity", expectedVersion: 0, createdBy: ownerB, sourceSystem: "integration:p4-underwriting" });

    const committeePolicyId = randomUUID();
    const committeePolicy = JSON.stringify({
      schemaVersion: "pe-ic-policy.v1",
      quorum: { kind: "MIN_COUNT", minimum: 1 }, threshold: { kind: "SIMPLE_MAJORITY" },
      abstentionsCountForQuorum: true, deferralsCountForQuorum: false,
      abstentionsCountAsNonApprove: true, deferralsCountAsNonApprove: true,
      memoChange: "REQUIRE_REVOTE", underwritingRunChange: "REQUIRE_NEW_RECOMMENDATION",
      requiredQuestionWaiverAllowed: false, conditionWaiverAllowed: false,
      allowedPrimaryRunValidities: ["VALID"],
    });
    await admin.query(`INSERT INTO finnor_os.domain_policies
      (id,tenant_id,action_type,policy,requires_confirmation,version,effective_from)
      VALUES($1,$2,'private_equity:ic_process',$3::jsonb,false,1,now())`, [committeePolicyId, tenantA, committeePolicy]);
    await admin.query(`INSERT INTO finnor_os.domain_policy_revisions
      (id,tenant_id,policy_id,action_type,version,policy,requires_confirmation,effective_from)
      SELECT $1,tenant_id,id,action_type,version,policy,requires_confirmation,effective_from
        FROM finnor_os.domain_policies WHERE tenant_id=$2 AND id=$3`, [policyRevisionId, tenantA, committeePolicyId]);

    const createdDealA = await createDeal(ctxA, {
      targetOrganizationId: targetA,
      name: "P4 deterministic LBO",
      dealLeadEmployeeId: ownerA,
      signedLoiAt: new Date(Date.now() - 86_400_000),
      targetClosingAt: new Date(Date.now() + 30 * 86_400_000),
    });
    dealA = idOf(createdDealA.row as Record<string, unknown>);
    investmentCaseA = idOf((await createInvestmentCase(ctxA, { dealId: dealA, title: "P4 base investment case" })).row as Record<string, unknown>);

    const createdDealB = await createDeal(ctxB, {
      targetOrganizationId: targetB,
      name: "P4 tenant-isolation LBO",
      dealLeadEmployeeId: ownerB,
      signedLoiAt: new Date(Date.now() - 86_400_000),
      targetClosingAt: new Date(Date.now() + 30 * 86_400_000),
    });
    investmentCaseB = idOf((await createInvestmentCase(ctxB, {
      dealId: idOf(createdDealB.row as Record<string, unknown>),
      title: "P4 foreign investment case",
    })).row as Record<string, unknown>);

    await admin.query("SELECT pg_sleep(0.01)");
    preSourcesAt = iso((await admin.query<{ at: Date }>("SELECT clock_timestamp() at")).rows[0]!.at);
    await admin.query("SELECT pg_sleep(0.01)");

    const artifact = await ingestArtifact(actorA, {
      title: "P4 mapped LBO.xlsx",
      bytes: readFileSync(CORPUS),
      origin: "manual_upload",
      sourceSystem: "integration:p4-underwriting",
    });
    documentId = artifact.documentId;
    baseDocumentVersionId = String(artifact.version.id);
    const artifactInput = artifact.ir.nodes.find((node) => node.id === "cell:2!D10");
    const artifactOutput = artifact.ir.nodes.find((node) => node.id === "cell:2!D5");
    if (!artifactInput || !artifactOutput) throw new Error("P4 fixture is missing its exact SpreadsheetIR anchors");

    const evidenceSource = await createEvidenceSource(tenantA, {
      sourceKey: `p4-exit-adjustments-${randomUUID()}`,
      sourceType: "underwriting_fixture",
      title: "P4 exact exit-adjustment evidence",
    });
    const evidence = await appendEvidenceVersion(tenantA, evidenceSource.id, {
      content: "The independently observed exit adjustment is exactly zero.",
      snapshot: { exit: { adjustments: "0" } },
      asOf: new Date(),
      retrievedAt: new Date(),
    });
    evidenceVersionId = evidence.versionId;

    const assumption = await createAssumption(ctxA, {
      dealId: dealA,
      investmentCaseId: investmentCaseA,
      assumptionKey: "exit_multiple",
      statement: "Base exit multiple",
      valueType: "number",
      value: 5,
      unit: "multiple",
      materiality: "critical",
    });
    assumptionId = idOf(assumption.row as Record<string, unknown>);
    await attachCanonicalEvidence(ctxA, {
      dealId: dealA,
      entity: { entityType: "pe_assumption", entityId: assumptionId },
      evidenceSourceId: evidenceSource.id,
      evidenceVersionId,
      relationship: "supports",
    });

    const fixture = firstGoldenLbo();
    config = fixture.config;
    config.modelVersion = "integration-p4-v1";
    config.inputBindings = {
      "entry.enterprise_value": {
        kind: "artifact_anchor",
        documentId,
        documentVersionId: baseDocumentVersionId,
        anchorId: artifactInput.id,
        anchorHash: artifactInput.hash,
      },
      "exit.multiple": { kind: "p1_assumption", assumptionId },
      "exit.adjustments": {
        kind: "evidence_version",
        evidenceVersionId,
        valuePath: "exit.adjustments",
      },
    };
    values = fixture.inputs;
    values.investmentCaseId = investmentCaseA;

    const logicalModel = await createUnderwritingModel(ctxA, {
      investmentCaseId: investmentCaseA,
      modelKey: "standard_lbo_v1",
      name: "P4 standard LBO v1",
    });
    modelId = idOf(logicalModel);
    const modelVersion = await createUnderwritingModelVersion(ctxA, {
      modelId,
      definition: createStandardLboModel(config),
    });
    modelVersionId = idOf(modelVersion);

    await admin.query("SELECT pg_sleep(0.01)");
    knownWorldAt = iso((await admin.query<{ at: Date }>("SELECT clock_timestamp() at")).rows[0]!.at);
    values.worldAt = knownWorldAt;
    explicitInputs = fixtureExplicitInputs(config, values, new Set([
      "entry.enterprise_value", "exit.multiple", "exit.adjustments",
    ]));

    const runStarted = performance.now();
    baseRun = await createUnderwritingRun(ctxA, {
      investmentCaseId: investmentCaseA,
      modelVersionId,
      worldAt: knownWorldAt,
      idempotencyKey: `p4-base-${randomUUID()}`,
      explicitInputs,
    }) as PersistedRun;
    runServiceLatencyMs = performance.now() - runStarted;
    noHindsightRun = await createUnderwritingRun(ctxA, {
      investmentCaseId: investmentCaseA,
      modelVersionId,
      worldAt: preSourcesAt,
      idempotencyKey: `p4-no-hindsight-${randomUUID()}`,
      explicitInputs,
    }) as PersistedRun;

    const scenario = await createUnderwritingScenario(ctxA, {
      investmentCaseId: investmentCaseA,
      modelVersionId,
      scenario: {
        schemaVersion: "underwriting-scenario.v1",
        name: "P4 downside",
        overrides: [{ nodeId: "exit.multiple", value: decimal("4") }],
      },
    });
    scenarioId = idOf(scenario);
    scenarioRun = await createUnderwritingRun(ctxA, {
      investmentCaseId: investmentCaseA,
      modelVersionId,
      scenarioId,
      baseRunId: baseRun.id,
      worldAt: knownWorldAt,
      idempotencyKey: `p4-scenario-${randomUUID()}`,
    }) as PersistedRun;

    sensitivity = await createUnderwritingSensitivity(ctxA, {
      baseRunId: baseRun.id,
      idempotencyKey: `p4-sensitivity-${randomUUID()}`,
      definition: {
        schemaVersion: "underwriting-sensitivity.v1",
        name: "P4 exit-multiple sensitivity",
        rowAxis: { nodeId: "exit.multiple", values: [decimal("4"), decimal("5"), decimal("6")] },
        outputNodeIds: ["gross_sponsor_moic", "gross_sponsor_xirr"],
      },
    });
    sensitivityId = idOf(sensitivity);

    const outputBinding = await createUnderwritingArtifactBinding(ctxA, {
      investmentCaseId: investmentCaseA,
      modelVersionId,
      documentId,
      documentVersionId: baseDocumentVersionId,
      direction: "output",
      bindingMode: "write_and_compare",
      modelNodeId: "output.transaction.entry_enterprise_value",
      anchorId: artifactOutput.id,
      anchorHash: artifactOutput.hash,
      comparisonPolicy: { mode: "EXACT_DECIMAL" },
    });
    outputBindingId = idOf(outputBinding);
    comparisonBeforeProjection = await compareUnderwritingRunToArtifact(ctxA, {
      runId: baseRun.id,
      documentId,
      documentVersionId: baseDocumentVersionId,
    });

    const expectedValue = decimal(String(baseRun.result.outputs["output.transaction.entry_enterprise_value"]!.value));
    const projectionStarted = performance.now();
    const draft = await createDraft(actorA, documentId, baseDocumentVersionId);
    const patched = await applyArtifactPatch(actorA, documentId, {
      baseVersionId: baseDocumentVersionId,
      draftKey: draft.draftKey,
      operations: [{
        type: "set_number",
        sheetId: "2",
        address: "D5",
        value: expectedValue,
        expectedHash: artifactOutput.hash,
      }],
    });
    projectedDocumentVersionId = "version" in patched ? String(patched.version.id) : String(patched.versionId);
    versionCountBeforeRecoveredProjection = (await admin.query<{ count: number }>(
      "SELECT count(*)::int count FROM finnor_os.document_versions WHERE tenant_id=$1 AND document_id=$2",
      [tenantA, documentId],
    )).rows[0]!.count;
    projection = await projectUnderwritingOutputs(ctxA, {
      runId: baseRun.id,
      documentId,
      baseVersionId: baseDocumentVersionId,
      idempotencyKey: `p4-projection-${randomUUID()}`,
    });
    artifactProjectionLatencyMs = performance.now() - projectionStarted;
    projectionId = idOf(projection);
    versionCountAfterRecoveredProjection = (await admin.query<{ count: number }>(
      "SELECT count(*)::int count FROM finnor_os.document_versions WHERE tenant_id=$1 AND document_id=$2",
      [tenantA, documentId],
    )).rows[0]!.count;
    projectionReplay = await projectUnderwritingOutputs(ctxA, {
      runId: baseRun.id,
      documentId,
      baseVersionId: baseDocumentVersionId,
      idempotencyKey: String(projection.idempotency_key),
    });

    assumptionHistoryBeforeRevision = (await admin.query<{ count: number }>(
      "SELECT count(*)::int count FROM finnor_os.canonical_entity_versions WHERE tenant_id=$1 AND entity_type='pe_assumption' AND entity_id=$2",
      [tenantA, assumptionId],
    )).rows[0]!.count;
    await admin.query("SELECT pg_sleep(0.01)");
    replacementAssumptionId = randomUUID();
    await reviseAssumption(ctxA, {
      assumptionId,
      expectedVersion: 1,
      replacement: {
        id: replacementAssumptionId,
        statement: "Revised current exit multiple",
        valueType: "number",
        value: 6,
        unit: "multiple",
        materiality: "critical",
      },
    });
    await admin.query("SELECT pg_sleep(0.01)");
    currentWorldAt = iso((await admin.query<{ at: Date }>("SELECT clock_timestamp() at")).rows[0]!.at);
    historicalReplay = await createUnderwritingRun(ctxA, {
      investmentCaseId: investmentCaseA,
      modelVersionId,
      worldAt: knownWorldAt,
      idempotencyKey: `p4-historical-replay-${randomUUID()}`,
      explicitInputs,
    }) as PersistedRun;
    currentRun = await createUnderwritingRun(ctxA, {
      investmentCaseId: investmentCaseA,
      modelVersionId,
      worldAt: currentWorldAt,
      idempotencyKey: `p4-current-old-binding-${randomUUID()}`,
      explicitInputs,
    }) as PersistedRun;
    baseReplay = await createUnderwritingRun(ctxA, {
      investmentCaseId: investmentCaseA,
      modelVersionId,
      worldAt: knownWorldAt,
      idempotencyKey: String((await admin.query<{ key: string }>(
        "SELECT idempotency_key key FROM finnor_os.underwriting_runs WHERE id=$1",
        [baseRun.id],
      )).rows[0]!.key),
      explicitInputs,
    }) as PersistedRun;
  }, 120_000);

  it("coalesces a recurring cut and fences pause, revoke and in-flight revision changes before accepting it", async () => {
    const enrollment = { command: "create", requestId: randomUUID(), baselineRunId: baseRun.id, deadlineSeconds: 600 } as const;
    const [first, retry] = await Promise.all([manageUnderwritingResponsibility(ctxA.auth, enrollment),
      manageUnderwritingResponsibility(ctxA.auth, enrollment)]);
    expect(first).toEqual(retry);
    await expect(manageUnderwritingResponsibility(ctxA.auth, { ...enrollment, deadlineSeconds: 601 })).rejects.toThrow("no longer reusable");
    const owned = await readUnderwritingResponsibilities(ctxA.auth, investmentCaseA, modelId);
    expect(owned.responsibilities.filter(row => row.id === enrollment.requestId)).toEqual([
      expect.objectContaining({ revision: 1, state: "active", baselineRunId: baseRun.id, acceptedAt: null, deadlineSeconds: 600 }),
    ]);
    expect((await readUnderwritingResponsibilities(ctxB.auth, investmentCaseA, modelId)).responsibilities).toEqual([]);
    const stale = { responsibilityId: enrollment.requestId, expectedRevision: 1, expectedState: "active" } as const;
    await manageUnderwritingResponsibility(ctxA.auth, { command: "pause", ...stale });
    await expect(manageUnderwritingResponsibility(ctxA.auth, { command: "revoke", ...stale })).rejects.toThrow("state changed");
    await expect(manageUnderwritingResponsibility(ctxA.auth, { command: "trigger", responsibilityId: enrollment.requestId,
      sourceRunId: baseRun.id, expectedRevision: 2 })).rejects.toThrow("revision changed");
    const makeResponsibility = async () => {
      const response = await manageUnderwritingResponsibility(ctxA.auth, { command: "create", baselineRunId: baseRun.id, deadlineSeconds: 600 });
      if (response.kind !== "control") throw new Error("Expected enrolled responsibility");
      return response.responsibility.id;
    };
    const matrix = await getUnderwritingSensitivity(ctxA, sensitivityId) as { cells: Array<{ runId: string }> };
    await expect(manageUnderwritingResponsibility(ctxA.auth, {
      command: "create", baselineRunId: matrix.cells[0]!.runId, deadlineSeconds: 600,
    })).rejects.toThrow("Eligible canonical underwriting run not found");
    const changedInputs = structuredClone(explicitInputs);
    changedInputs["entry.transaction_fees"]!.value = decimal("1");
    const createSource = (key: string, worldAt = knownWorldAt) => createUnderwritingRun(ctxA, {
      investmentCaseId: investmentCaseA, modelVersionId, worldAt,
      idempotencyKey: key, explicitInputs: changedInputs,
    });
    const source = await createSource(`responsibility-source-${randomUUID()}`);
    const duplicate = await createSource(`responsibility-duplicate-${randomUUID()}`);
    expect(source.result).toMatchObject({ status: "SUCCEEDED", validity: "VALID" });
    expect(source.inputSnapshot.semanticHash).not.toBe(baseRun.inputSnapshot.semanticHash);
    expect(duplicate.inputSnapshot.semanticHash).toBe(source.inputSnapshot.semanticHash);
    const orchestrator = new FinnorOrchestrator();
    const trigger = async (responsibilityId: string, sourceRunId = source.id) => {
      const result = await manageUnderwritingResponsibility(ctxA.auth, { command: "trigger", responsibilityId, sourceRunId });
      if (result.kind !== "trigger" || !result.workId) throw new Error("Expected bound Work");
      return { ...result, workId: result.workId };
    };
    const delivery = async (workId: string) => {
      const row = (await admin.query<{ objective_loop_id: string }>(
        "SELECT objective_loop_id FROM finnor_os.outcome_pack_runs WHERE tenant_id=$1 AND work_id=$2", [tenantA, workId])).rows[0]!;
      return () => orchestrator.runObjectiveIteration({ tenantId: tenantA, workId, objectiveLoopId: row.objective_loop_id, deferToWorkforceJob: true });
    };

    const pausedId = await makeResponsibility();
    const historical = await createSource(randomUUID(), new Date(Date.parse(knownWorldAt) - 1).toISOString());
    expect(historical.result).toMatchObject({ status: "SUCCEEDED", validity: "VALID" });
    await expect(manageUnderwritingResponsibility(ctxA.auth, {
      command: "trigger", responsibilityId: pausedId, sourceRunId: historical.id,
    })).rejects.toThrow("No new canonical input cut after the baseline");
    const [left, right] = await Promise.all([trigger(pausedId), trigger(pausedId)]);
    expect(right.workId).toBe(left.workId);
    expect(right.obligation.id).toBe(left.obligation.id);
    expect([left.duplicate, right.duplicate].sort()).toEqual([false, true]);
    const run = await delivery(left.workId);
    await manageUnderwritingResponsibility(ctxA.auth, { command: "pause", responsibilityId: pausedId, expectedRevision: 1 });
    expect(await run()).toBe("continue");
    expect((await trigger(pausedId)).status).toBe("paused");
    const deliveryJobs = `FROM finnor_os.jobs WHERE tenant_id=$1 AND type='run_objective_iteration' AND payload->>'workId'=$2`;
    await admin.query(`UPDATE finnor_os.jobs SET status='completed',completed_at=clock_timestamp()
      WHERE id IN (SELECT id ${deliveryJobs})`, [tenantA, left.workId]);
    await manageUnderwritingResponsibility(ctxA.auth, { command: "resume", responsibilityId: pausedId, expectedRevision: 1 });
    expect((await admin.query(`SELECT id ${deliveryJobs} AND status='queued'`, [tenantA, left.workId])).rowCount).toBe(1);
    const recheck = underwritingRepository.assertRecurringUnderwritingEvidenceCurrentTx;
    const observePrincipal = vi.spyOn(underwritingRepository, "assertRecurringUnderwritingEvidenceCurrentTx")
      .mockImplementationOnce(async (...args) => {
        const { rows } = await args[2].query("SELECT current_setting('app.user_id', true) AS principal");
        expect(rows[0]?.principal).toBe(ownerA);
        return recheck(...args);
      });
    try {
      expect(await run()).toBe("completed");
      expect(observePrincipal).toHaveBeenCalledOnce();
    } finally {
      observePrincipal.mockRestore();
    }
    // Simulate losing the completion acknowledgement: replay resolves the original
    // outcome, even when delivered with another materialization of the same cut.
    expect(await run()).toBe("completed");
    const reconciled = await trigger(pausedId, duplicate.id);
    expect(reconciled).toMatchObject({ status: "accepted", duplicate: true,
      obligation: { id: left.obligation.id, sourceRunId: source.id, responsibilityRevision: 1 },
      receipt: { obligationId: left.obligation.id, verification: { sourceRunId: source.id, sourceResultHash: source.result.resultSemanticHash } } });

    const revokedId = await makeResponsibility();
    const revoked = await trigger(revokedId);
    await manageUnderwritingResponsibility(ctxA.auth, { command: "revoke", responsibilityId: revokedId, expectedRevision: 1 });
    expect(await (await delivery(revoked.workId))()).toBe("blocked");
    expect((await trigger(revokedId)).receipt).toBeNull();

    const revisedId = await makeResponsibility();
    const revised = await trigger(revisedId);
    const deliverOld = await delivery(revised.workId);
    const verify = underwritingRepository.verifyRecurringUnderwritingCut;
    let entered!: () => void;
    let resume!: () => void;
    const beforeFinish = new Promise<void>(resolve => { entered = resolve; });
    const allowFinish = new Promise<void>(resolve => { resume = resolve; });
    const spy = vi.spyOn(underwritingRepository, "verifyRecurringUnderwritingCut").mockImplementationOnce(async (...args) => {
      const evidence = await verify(...args);
      entered();
      await allowFinish;
      return evidence;
    });
    const inFlight = deliverOld();
    try {
      await Promise.race([beforeFinish, inFlight.then(() => { throw new Error("Attempt ended without entering verifier"); })]);
      await manageUnderwritingResponsibility(ctxA.auth, { command: "revise", responsibilityId: revisedId, expectedRevision: 1,
        baselineRunId: baseRun.id, deadlineSeconds: 300 });
    } finally {
      resume();
      spy.mockRestore();
      await inFlight;
    }
    expect(await inFlight).toBe("blocked");
    expect((await trigger(revisedId)).status).toBe("superseded");
    const counts = await admin.query(
      `SELECT (SELECT count(*)::int FROM finnor_os.underwriting_acceptance_receipts WHERE tenant_id=$1) receipts,
        (SELECT count(*)::int FROM finnor_os.work_objective_steps WHERE tenant_id=$1 AND work_id=$2) revoked_steps,
        (SELECT count(*)::int FROM finnor_os.domain_actions WHERE tenant_id=$1 AND work_id=ANY($3::uuid[])) actions`,
      [tenantA, revoked.workId, [left.workId, revoked.workId, revised.workId]]);
    expect(counts.rows[0]).toEqual({ receipts: 1, revoked_steps: 0, actions: 0 });
  });

  it("reads the current deal-bound exhibit pages and refuses an inconsistent EBITDA basis", async () => {
    const sourceDealId = idOf((await createDeal(ctxA, {
      name: "Cited entry integration", targetOrganizationId: targetA, dealLeadEmployeeId: ownerA,
      signedLoiAt: new Date("2025-01-01"), targetClosingAt: new Date("2025-06-01"),
    })).row);
    const put = async (label: string, content: string, previous?: { documentId: string; versionId: string }) => {
      const body = `BT /F1 8 Tf 20 740 Td (${content}) Tj ET\n`;
      const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 1800 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
        `<< /Length ${body.length} >>\nstream\n${body}endstream`, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
      let pdf = "%PDF-1.4\n";
      const offsets = objects.map((value, i) => {
        const offset = pdf.length;
        pdf += `${i + 1} 0 obj\n${value}\nendobj\n`;
        return offset;
      });
      const xref = pdf.length;
      pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
      const artifact = await ingestArtifact(actorA, {
        title: `${label}.pdf`, bytes: Buffer.from(pdf), origin: "manual_upload",
        sourceSystem: "integration:entry-exhibit", sourceRef: `${label}:p1:deal`,
        ...(previous ? { documentId: previous.documentId, parentVersionId: previous.versionId, expectedHead: previous.versionId } : {}),
      });
      const page = artifact.ir.nodes.find(node => node.kind === "page")!;
      await bindArtifact(actorA, artifact.documentId, {
        versionId: artifact.version.id, anchorId: page.id, anchorHash: page.hash,
        targetKind: "canonical_entity", targetEntityType: "pe_deal", targetId: sourceDealId,
      });
      if (!previous) await attachCanonicalDocument(ctxA, {
        dealId: sourceDealId, entity: { entityType: "pe_deal", entityId: sourceDealId }, documentId: artifact.documentId, linkRole: "source",
      });
      return { documentId: artifact.documentId, versionId: artifact.version.id };
    };
    const seller = await put("Seller", "USD millions. LTM revenue: 85. Adjusted EBITDA: 17. Asking EV: 140.");
    const qoe = await put("Earnings", "Starting from seller adjusted EBITDA of 17, remove 2 of unsupported add-backs and 1 of nonrecurring income. Both adjustments reduce recurring earnings and are independent.");
    const debt = await put("Debt", "Proposed debt is 60. Illustrative entry covenant: debt divided by lender EBITDA must not exceed 5x. Lender EBITDA for this exercise equals signed quality of earnings EBITDA. This is a draft, not a commitment.");
    const mandate = await put("Policy", "Do not approve entry at enterprise value above 9x verified recurring EBITDA. Enterprise value cap, not equity cheque cap. Investment committee alone can grant an exception.");
    const input = { dealId: sourceDealId, sources: [seller, qoe, debt, mandate], monetaryUnit: { currency: "USD", scale: "millions" as const } };
    const facts = await readCitedEntryInputs(ctxA, input);
    expect(facts.sellerEbitda).toMatchObject({ value: "17", exhibitId: "Seller", location: "p1", versionId: seller.versionId });
    expect(facts.proposedDebt).toMatchObject({ value: "60", exhibitId: "Debt" });
    await expect(readCitedEntryInputs(ctxA, { ...input, monetaryUnit: { ...input.monetaryUnit, currency: "EUR" } }))
      .rejects.toMatchObject({ code: "ENTRY_UNIT_UNSUPPORTED" });
    const investmentCaseId = idOf((await createInvestmentCase(ctxA, { dealId: sourceDealId, title: "Cited entry" })).row);
    await activateInvestmentCase(ctxA, { investmentCaseId, expectedVersion: 1 });
    const definition = citedEntryModel("USD", "2025-01-01");
    const model = await createUnderwritingModel(ctxA, { investmentCaseId, modelKey: definition.modelKey, name: "Cited entry" });
    const legacyVersion = await createUnderwritingModelVersion(ctxA, { modelId: idOf(model), definition: {
      ...definition, modelVersion: "1", nodes: definition.nodes.filter(node => node.id !== "check.entry.debt_capacity"),
    } });
    const idempotencyKey = randomUUID();
    const work = await receiveWork({ tenantId: tenantA, userId: ownerA, channel: "console", instruction: "Calculate cited entry economics", idempotencyKey });
    await attachWorkToDealGraph(ctxA, {
      dealId: sourceDealId, workId: work.workId,
      entities: [{ entityType: "pe_deal", entityId: sourceDealId, relationship: "about" }],
    });
    const run = await runCitedEntryUnderwriting(ctxA, {
      dealId: sourceDealId, investmentCaseId, modelVersionId: idOf(legacyVersion), workId: work.workId,
      worldAt: new Date().toISOString(), idempotencyKey,
    });
    const { rows: [version] } = await admin.query<{ id: string; parent_version_id: string; version_key: string }>(
      "SELECT id,parent_version_id,version_key FROM finnor_os.underwriting_model_versions WHERE tenant_id=$1 AND id=$2",
      [tenantA, run.modelVersionId],
    );
    if (!version) throw new Error("Cited model upgrade was not persisted");
    expect(version).toMatchObject({ parent_version_id: idOf(legacyVersion), version_key: "2" });
    const sheet = await readCitedEntryCalculation(ctxA, run.id);
    expect((await getUnderwritingRun(ctxA, run.id)).scenarioId).toBeNull();
    expect(sheet?.figures).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: "recurringEbitda", value: "14", unit: "USD millions", citations: expect.stringContaining("Earnings p1") }),
      expect.objectContaining({ key: "enterpriseValueGap", value: "14", formula: "askingEnterpriseValue − enterpriseValueCap", citations: expect.stringContaining("Policy p1") }),
      expect.objectContaining({ key: "headroom", value: "10", citations: expect.stringContaining("Debt p1") }),
    ]));
    const participantId = randomUUID();
    await admin.query(`INSERT INTO finnor_os.users(id,tenant_id,email,role,status,display_name)
      VALUES($1,$2,$3,'participant','active','Source-denied participant')`,
    [participantId, tenantA, `${participantId}@test.invalid`]);
    const participant = { auth: { tenantId: tenantA, userId: participantId, employeeId: participantId, role: "participant" as const } };
    await expect(getUnderwritingRun(participant, run.id)).rejects.toMatchObject({ code: "PE_ENTITY_NOT_FOUND" });
    await expect(canReadCitedEntryCalculationDocument(ctxA, sheet!.documentId)).resolves.toBe(true);
    await expect(canReadCitedEntryCalculationDocument(participant, sheet!.documentId)).resolves.toBe(false);
    const enrolled = await manageUnderwritingResponsibility(ctxA.auth, {
      command: "create", baselineRunId: run.id, deadlineSeconds: 600,
    });
    if (enrolled.kind !== "control") throw new Error("Expected enrolled responsibility");
    const checkIcBasis = () => peTransaction(ctxA, (_db, client) => assertEvidenceRunTransactionCurrent(client, tenantA, run.id));
    const checkRecurringBasis = () => peTransaction(ctxA, (_db, client) =>
      underwritingRepository.assertRecurringUnderwritingEvidenceCurrentTx(ctxA, { baselineRunId: run.id, sourceRunId: run.id }, client));
    await expect(checkIcBasis()).resolves.toBe(true);
    await expect(checkRecurringBasis()).resolves.toBeUndefined();
    const qoe2 = await put("Earnings", "Starting from seller adjusted EBITDA of 17, remove 3 of unsupported add-backs and 1 of nonrecurring income. Both adjustments reduce recurring earnings and are independent.", qoe);
    await expect(checkIcBasis()).rejects.toMatchObject({ code: "ENTRY_SOURCE_SUPERSEDED" });
    await expect(checkRecurringBasis()).rejects.toMatchObject({ code: "ENTRY_SOURCE_SUPERSEDED" });
    const fresh = await runCitedEntryUnderwriting(ctxA, {
      dealId: sourceDealId, investmentCaseId, modelVersionId: idOf(version), workId: work.workId,
      worldAt: new Date().toISOString(), idempotencyKey: randomUUID(),
    });
    const command = { command: "trigger", responsibilityId: enrolled.responsibility.id, sourceRunId: fresh.id } as const;
    const submitted = await manageUnderwritingResponsibility(ctxA.auth, command);
    if (submitted.kind !== "trigger" || !submitted.workId) throw new Error("Expected bound Work");
    const { rows: [loop] } = await admin.query<{ objective_loop_id: string }>(
      "SELECT objective_loop_id FROM finnor_os.outcome_pack_runs WHERE tenant_id=$1 AND work_id=$2", [tenantA, submitted.workId]);
    expect(await new FinnorOrchestrator().runObjectiveIteration({ tenantId: tenantA, workId: submitted.workId,
      objectiveLoopId: loop!.objective_loop_id, deferToWorkforceJob: true })).toBe("completed");
    expect(await manageUnderwritingResponsibility(ctxA.auth, command)).toMatchObject({
      status: "accepted", receipt: { verification: { baselineRunId: run.id, sourceRunId: fresh.id } },
    });
    await expect(readCitedEntryInputs(ctxA, { ...input, sources: [seller, qoe, debt] })).rejects.toMatchObject({ code: "ENTRY_SOURCE_MISSING" });
    const checkFreshIcBasis = () => peTransaction(ctxA, (_db, client) => assertEvidenceRunTransactionCurrent(client, tenantA, fresh.id));
    await expect(checkFreshIcBasis()).resolves.toBe(true);
    const orgUnitId = randomUUID();
    await admin.query("INSERT INTO finnor_os.org_units(id,tenant_id,unit_key,name,kind,active) VALUES($1,$2,$3,'Investment Committee','team',true)", [orgUnitId, tenantA, orgUnitId]);
    const { config } = await createIcCommitteeConfiguration(ctxA, {
      committeeOrgUnitId: orgUnitId, policyRevisionId,
      members: [
        { employeeId: ownerA, memberRole: "CHAIR", chair: true, votingEligible: true, effectiveFrom: new Date(Date.now() - 60_000).toISOString() },
        { employeeId: participantId, memberRole: "MEMBER", votingEligible: true, effectiveFrom: new Date(Date.now() - 60_000).toISOString() },
      ],
      idempotencyKey: randomUUID(),
    });
    const opening = { dealId: sourceDealId, investmentCaseId, committeeConfigVersionId: idOf(config), primaryUnderwritingRunId: fresh.id };
    const icCaseId = idOf((await createIcCase(ctxA, { ...opening, idempotencyKey: randomUUID() })).row);
    const initialWorkspace = await getIcWorkspace(ctxA, { icCaseId, allowSupersededExhibit: true });
    expect(initialWorkspace).toMatchObject({
      underwriting: { run: { id: fresh.id }, eligibleUnderPinnedPolicy: true, eligibilityBlockers: [] },
    });
    const reselect = { icCaseId, expectedCaseVersion: 1, underwritingRunId: fresh.id, expectedPacketRevision: initialWorkspace.packetRevision!.id };
    await expect(selectPrimaryIcUnderwritingRun(ctxA, reselect)).resolves.toMatchObject({
      changed: false, idempotent: true, row: { version: 1, primaryUnderwritingRunId: fresh.id },
    });
    await beginIcPreparation(ctxA, { icCaseId, expectedVersion: 1, expectedPacketRevision: initialWorkspace.packetRevision!.id });
    const preparing = await getIcWorkspace(ctxA, { icCaseId });
    const memo = await ingestArtifact(actorA, {
      title: "Cited entry review.docx", origin: "manual_upload", bytes: createBlankArtifactBytes("docx"),
    });
    await attachCanonicalDocument(ctxA, {
      dealId: sourceDealId, entity: { entityType: "pe_deal", entityId: sourceDealId }, documentId: memo.documentId, linkRole: "governing",
    });
    const memoCut = await getIcWorkspace(ctxA, { icCaseId });
    await selectIcMemoVersion(ctxA, {
      icCaseId, expectedCaseVersion: Number(preparing.case.version), expectedPacketRevision: memoCut.packetRevision!.id,
      artifactRole: "MEMO", documentId: memo.documentId, documentVersionId: memo.version.id,
      underwritingRunId: fresh.id, evidenceCutoffAt: new Date().toISOString(), sourceCompleteness: "COMPLETE", idempotencyKey: randomUUID(),
    });
    const selected = await getIcWorkspace(ctxA, { icCaseId });
    await markIcReadyForReview(ctxA, {
      icCaseId, expectedVersion: Number(selected.case.version), expectedPacketRevision: selected.packetRevision!.id,
    });
    const reviewed = await getIcWorkspace(ctxA, { icCaseId });
    expect(reviewed.case.state).toBe("READY_FOR_REVIEW");
    const priorReview = { icCaseId, expectedVersion: Number(reviewed.case.version), expectedPacketRevision: reviewed.packetRevision!.id };
    const inconsistentQoe = await put("Earnings", "Starting from seller adjusted EBITDA of 16, remove 4 of unsupported add-backs and 1 of nonrecurring income. Both adjustments reduce recurring earnings and are independent.", qoe2);
    await expect(checkFreshIcBasis()).rejects.toMatchObject({ code: "ENTRY_SOURCE_SUPERSEDED" });
    await expect(selectPrimaryIcUnderwritingRun(ctxA, {
      ...reselect, expectedCaseVersion: priorReview.expectedVersion, expectedPacketRevision: priorReview.expectedPacketRevision,
    })).rejects.toMatchObject({ code: "ENTRY_SOURCE_SUPERSEDED" });
    await expect(getIcWorkspace(ctxA, { icCaseId })).rejects.toMatchObject({ code: "ENTRY_SOURCE_SUPERSEDED" });
    await expect(createIcCase(ctxA, { ...opening, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "ENTRY_SOURCE_SUPERSEDED" });
    await expect(markIcReadyForReview(ctxA, priorReview)).rejects.toMatchObject({ code: "ENTRY_SOURCE_SUPERSEDED" });
    const stale = await getIcWorkspace(ctxA, { icCaseId, allowSupersededExhibit: true });
    expect(stale).toMatchObject({
      case: { id: icCaseId, version: priorReview.expectedVersion, primaryUnderwritingRunId: fresh.id },
      underwriting: { run: { id: fresh.id }, checks: [], eligibleUnderPinnedPolicy: false, eligibilityBlockers: ["ENTRY_SOURCE_SUPERSEDED"] },
      readiness: { votingEligible: false, decisionEligible: false, aggregation: null, blockers: expect.arrayContaining(["ENTRY_SOURCE_SUPERSEDED"]) },
    });
    expect(Object.values(stale.controls)).not.toContain(true);
    expect(stale.packetRevision!.id).not.toBe(priorReview.expectedPacketRevision);

    const correctedEarnings = await put("Earnings", "Starting from seller adjusted EBITDA of 17, remove 3 of unsupported add-backs and 1 of nonrecurring income. Both adjustments reduce recurring earnings and are independent.", inconsistentQoe);
    const rerun = () => runCitedEntryUnderwriting(ctxA, {
      dealId: sourceDealId, investmentCaseId, modelVersionId: idOf(version), workId: work.workId,
      worldAt: new Date().toISOString(), idempotencyKey: randomUUID(),
    });
    const beforeAmendment = await rerun();
    const readHeadroom = (observed: Pick<typeof beforeAmendment, "result">) => observed.result.outputs["output.entry.headroom"]?.value;
    const lenderCapacity = (17n - 3n - 1n) * 5n;
    expect(lenderCapacity).toBe(65n);
    expect(readHeadroom(beforeAmendment)).toBe(String((lenderCapacity - 60n) * 1_000_000n));

    await withdrawIcCase(ctxA, { icCaseId, expectedVersion: priorReview.expectedVersion });
    const owner = { partyType: "employee" as const, partyId: ownerA };
    const financing = await createWorkstream(ctxA, { dealId: sourceDealId, kind: "financing", name: "Financing diligence", owner });
    await createDealRisk(ctxA, {
      dealId: sourceDealId, workstreamId: idOf(financing.row), owner,
      severity: "high", statement: "The proposed financing is not committed.",
    });
    const orchestrator = new FinnorOrchestrator();
    const recommend = async (underwritingRunId: string, keepOpen = false) => {
      const recommendationWork = await receiveWork({
        tenantId: tenantA, userId: ownerA, channel: "console", instruction: "Prepare a committee diligence recommendation.",
        idempotencyKey: randomUUID(),
      });
      await attachWorkToDealGraph(ctxA, {
        dealId: sourceDealId, workId: recommendationWork.workId,
        entities: [{ entityType: "pe_deal", entityId: sourceDealId, relationship: "about" }],
      });
      const candidateId = idOf((await createIcCase(ctxA, {
        ...opening, workId: recommendationWork.workId, primaryUnderwritingRunId: underwritingRunId, idempotencyKey: randomUUID(),
      })).row);
      const opened = await getIcWorkspace(ctxA, { icCaseId: candidateId });
      await beginIcPreparation(ctxA, { icCaseId: candidateId, expectedVersion: 1, expectedPacketRevision: opened.packetRevision!.id });
      const prep = await getIcWorkspace(ctxA, { icCaseId: candidateId });
      const selection = await selectIcMemoVersion(ctxA, {
        icCaseId: candidateId, expectedCaseVersion: Number(prep.case.version), expectedPacketRevision: prep.packetRevision!.id,
        artifactRole: "MEMO", documentId: memo.documentId, documentVersionId: memo.version.id,
        underwritingRunId, evidenceCutoffAt: new Date().toISOString(), sourceCompleteness: "COMPLETE", idempotencyKey: randomUUID(),
      });
      const drafted = await orchestrator.draftKnownAction("prepare_ic_recommendation", {
        dealId: sourceDealId, icCaseId: candidateId, expectedCaseVersion: selection.case.version,
        memoId: selection.memo.id, underwritingRunId,
      }, tenantA, { workId: recommendationWork.workId, initiatedBy: ownerA, source: "p4-governed-integration" });
      expect(drafted.result).toMatchObject({ status: "success", output: { pendingConfirmation: true } });
      const { rows: [effect] } = await admin.query<{ semantic_hash: string; effect: BusinessEffectSet }>(
        "SELECT semantic_hash,effect FROM finnor_os.business_effects WHERE tenant_id=$1 AND domain_action_id=$2", [tenantA, drafted.action.id],
      );
      const approved = await orchestrator.decide(drafted.action.id, tenantA, "approve", ownerA, {
        role: "owner", typedConfirmation: true, expectedEffectHash: effect!.semantic_hash,
      });
      expect(approved).toMatchObject({ status: "success", output: { queued: true } });
      const execution = await driveDurableAction(tenantA, drafted.action.id);
      expect(execution).toMatchObject({ status: "success", output: { verified: true } });
      const current = await getIcWorkspace(ctxA, { icCaseId: candidateId });
      expect(current.currentRecommendation).toMatchObject({
        outcome: "CONTINUE_DILIGENCE", underwritingRunId, memoId: selection.memo.id,
      });
      expect(current.decision).toBeNull();
      if (!keepOpen) await withdrawIcCase(ctxA, { icCaseId: candidateId, expectedVersion: Number(current.case.version) });
      return { candidateId, current, effect: effect!.effect, workId: recommendationWork.workId, outcome: current.currentRecommendation!.outcome };
    };
    const originalRecommendation = await recommend(beforeAmendment.id);
    const amendedSeller = await put("Seller", "USD millions. LTM revenue: 86. Adjusted EBITDA: 17. Asking EV: 140.", seller);
    const control = await rerun();
    expect(control.result.outputs).toEqual(beforeAmendment.result.outputs);
    expect(control.result.validity).toEqual(beforeAmendment.result.validity);
    const legacy = await createUnderwritingRun(ctxA, {
      investmentCaseId, modelVersionId: idOf(legacyVersion), workId: work.workId,
      worldAt: new Date().toISOString(), idempotencyKey: randomUUID(),
      explicitInputs: Object.fromEntries(Object.entries(control.inputSnapshot.values).map(([key, input]) => [
        key, { value: input.value, truthClass: input.truthClass, provenance: input.provenance, reason: input.reason },
      ])) as Record<string, ExplicitUnderwritingInput>,
    });
    const controlled = await recommend(legacy.id, true);
    expect(controlled.current.underwriting?.run).toMatchObject({ id: legacy.id, modelVersionId: idOf(legacyVersion) });
    expect(controlled.current.underwriting?.eligibleUnderPinnedPolicy).toBe(true);
    expect(controlled.outcome).toBe(originalRecommendation.outcome);
    await expect(observeCreatedCanonicalEffect(tenantA, controlled.effect)).resolves.toMatchObject({ outcome: "CONTINUE_DILIGENCE" });

    const amendedDebt = await put("Debt", "Proposed debt is 75. Illustrative entry covenant: debt divided by lender EBITDA must not exceed 5x. Lender EBITDA for this exercise equals signed quality of earnings EBITDA. This is a draft, not a commitment.", debt);
    await expect(peTransaction(ctxA, (_db, client) => assertEvidenceRunTransactionCurrent(client, tenantA, legacy.id)))
      .rejects.toMatchObject({ code: "ENTRY_SOURCE_SUPERSEDED" });
    const amendedAction = await orchestrator.draftKnownAction("create_underwriting_run", {
      dealId: sourceDealId, investmentCaseId, modelVersionId: idOf(legacyVersion),
    }, tenantA, { workId: work.workId, initiatedBy: ownerA, source: "p4-governed-integration" });
    if (amendedAction.result.output?.pendingConfirmation) {
      const effect = (await admin.query<{ semantic_hash: string }>(
        "SELECT semantic_hash FROM finnor_os.business_effects WHERE tenant_id=$1 AND domain_action_id=$2",
        [tenantA, amendedAction.action.id])).rows[0]!;
      expect(await orchestrator.decide(amendedAction.action.id, tenantA, "approve", ownerA, {
        role: "owner", typedConfirmation: true, expectedEffectHash: effect.semantic_hash,
      })).toMatchObject({ status: "success", output: { queued: true } });
    } else {
      expect(amendedAction.result).toMatchObject({ status: "success", output: { queued: true } });
    }
    expect(await driveDurableAction(tenantA, amendedAction.action.id)).toMatchObject({ status: "failure" });
    const { rows: [amended] } = await admin.query<Pick<typeof beforeAmendment, "id" | "result" | "inputSnapshot" | "modelVersionId">>(
      'SELECT id,result,input_snapshot AS "inputSnapshot",model_version_id AS "modelVersionId" FROM finnor_os.underwriting_runs WHERE tenant_id=$1 AND idempotency_key=$2',
      [tenantA, amendedAction.action.id]);
    if (!amended) throw new Error("Amended underwriting run was not persisted");
    expect(amended.modelVersionId).toBe(idOf(version));
    expect(amended.inputSnapshot.values["entry.proposed_debt"]?.provenance).toEqual([
      expect.objectContaining({ kind: "cited_entry_exhibit", id: debt.documentId, versionId: amendedDebt.versionId }),
    ]);
    expect(readHeadroom(amended)).toBe(String((lenderCapacity - 75n) * 1_000_000n));
    expect(amended.result).toMatchObject({ status: "SUCCEEDED", validity: "INVALID", checks: [
      { code: "DEBT_CAPACITY_EXCEEDED", passed: false, severity: "error" },
    ] });
    await expect(observeCreatedCanonicalEffect(tenantA, controlled.effect)).resolves.toBeNull();
    const blocked = await getIcWorkspace(ctxA, { icCaseId: controlled.candidateId, allowSupersededExhibit: true });
    expect(blocked).toMatchObject({ case: { state: "BLOCKED", primaryUnderwritingRunId: legacy.id },
      readiness: { votingEligible: false, decisionEligible: false } });
    expect(blocked.packetRevision!.id).not.toBe(controlled.current.packetRevision!.id);
    expect(blocked.debtCapacityHandoff).toMatchObject({
      packetRevisionId: blocked.packetRevision!.id, supersededRunId: legacy.id, amendedRunId: amended.id,
      amendmentVersionId: amendedDebt.versionId, headroom: "-10000000",
    });
    expect(blocked.recommendations).toHaveLength(1);
    const refused = await orchestrator.draftKnownAction("prepare_ic_recommendation", {
      dealId: sourceDealId, icCaseId: controlled.candidateId, expectedCaseVersion: blocked.case.version,
      memoId: blocked.case.currentMemoId, underwritingRunId: amended.id,
    }, tenantA, { workId: controlled.workId, initiatedBy: ownerA, source: "p4-governed-integration" });
    expect(refused.result.status).not.toBe("success");

    const participantRole = randomUUID();
    await admin.query("INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES($1,$2,$1::uuid::text,'Case duty')", [participantRole, tenantA]);
    await admin.query("INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope) VALUES($1,$2,$3,$4)",
      [tenantA, participantId, participantRole, { kind: "resources", resourceType: "pe_ic_case", resourceIds: [controlled.candidateId] }]);
    await admin.query(`INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required)
      SELECT $1,$2,capability,'pe_ic_case','allow','high',false FROM unnest(ARRAY['ic:review_packet','ic:record_vote']) capability`,
    [tenantA, participantRole]);
    const unassigned = randomUUID();
    await admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role,status) VALUES($1,$2,$3,'participant','active')",
      [unassigned, tenantA, unassigned + "@test.invalid"]);
    for (const key of ["AUTH_DEV_BYPASS", "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "RATE_LIMIT_PER_MINUTE", "RATE_LIMIT_IP_PER_MINUTE",
      "FINNOR_AUTH_PROVIDER", "FINNOR_ENVIRONMENT"]) vi.stubEnv(key, process.env[key]);
    vi.stubEnv("FINNOR_AUTH_PROVIDER", "supabase");
    vi.stubEnv("FINNOR_ENVIRONMENT", "staging");
    const issuer = await ownedHttp(resolve(import.meta.dirname, "../../.."), admin);
    let currentDebt = amendedDebt;
    let currentSeller = amendedSeller;
    try {
      const read = async (employeeId: string, path: string) => await fetch(issuer.origin + "/api/private-equity/ic/" + path, {
        headers: { authorization: "Bearer " + await issuer.issue(employeeId) },
      });
      const assigned = await read(participantId, "assignments");
      expect(assigned.status).toBe(200);
      expect(await assigned.json()).toEqual({ employeeId: participantId, tasks: [{
        kind: "BLOCKED_REVIEW", id: controlled.candidateId, reason: "DEBT_CAPACITY_EXCEEDED",
        packetRevisionId: blocked.packetRevision!.id, supersededRunId: legacy.id, amendedRunId: amended.id,
        amendmentVersionId: amendedDebt.versionId, currency: "USD", priorProposedDebt: "60000000",
        proposedDebt: "75000000", debtCapacity: "65000000", headroom: "-10000000",
      }] });
      const denied = await read(unassigned, "assignments");
      expect(denied.status).toBe(200);
      expect(await denied.json()).toEqual({ employeeId: unassigned, tasks: [] });
      expect((await read(participantId, "cases/" + controlled.candidateId)).status).toBe(404);
      const latestDebt = await put("Debt", "Proposed debt is 80. Illustrative entry covenant: debt divided by lender EBITDA must not exceed 5x. Lender EBITDA for this exercise equals signed quality of earnings EBITDA. This is a draft, not a commitment.", amendedDebt);
      currentDebt = latestDebt;
      const latestSeller = await put("Seller", "USD millions. LTM revenue: 87. Adjusted EBITDA: 17. Asking EV: 140.", amendedSeller);
      const latestRun = await rerun();
      expect(await (await read(participantId, "assignments")).json()).toEqual({ employeeId: participantId, tasks: [
        expect.objectContaining({ kind: "BLOCKED_REVIEW", supersededRunId: legacy.id, amendedRunId: latestRun.id,
          amendmentVersionId: latestDebt.versionId, headroom: "-15000000" }),
      ] });
      const latestEarnings = await put("Earnings", "Starting from seller adjusted EBITDA of 17, remove 4 of unsupported add-backs and 1 of nonrecurring income. Both adjustments reduce recurring earnings and are independent.", correctedEarnings);
      expect(await (await read(participantId, "assignments")).json()).toEqual({ employeeId: participantId, tasks: [] });
      const rebasedRun = await rerun();
      expect(await (await read(participantId, "assignments")).json()).toEqual({ employeeId: participantId, tasks: [
        expect.objectContaining({ kind: "BLOCKED_REVIEW", supersededRunId: legacy.id, amendedRunId: rebasedRun.id,
          amendmentVersionId: latestEarnings.versionId, proposedDebt: "80000000", debtCapacity: "60000000", headroom: "-20000000" }),
      ] });
      currentSeller = await put("Seller", "USD millions. LTM revenue: 88. Adjusted EBITDA: 17. Asking EV: 140.", latestSeller);
      expect(await (await read(participantId, "assignments")).json()).toEqual({ employeeId: participantId, tasks: [] });
      const refreshedRun = await rerun();
      expect(await (await read(participantId, "assignments")).json()).toEqual({ employeeId: participantId, tasks: [
        expect.objectContaining({ kind: "BLOCKED_REVIEW", amendedRunId: refreshedRun.id,
          amendmentVersionId: latestEarnings.versionId, headroom: "-20000000" }),
      ] });
      await rerun();
      expect(await (await read(participantId, "assignments")).json()).toEqual({ employeeId: participantId, tasks: [
        expect.objectContaining({ amendedRunId: refreshedRun.id, amendmentVersionId: latestEarnings.versionId }),
      ] });
      const { rows: [handoffEvent] } = await admin.query(
        "SELECT payload FROM finnor_os.business_events WHERE tenant_id=$1 AND entity_id=$2 AND event_type='ENTRY_SOURCE_SUPERSEDED'",
        [tenantA, refreshedRun.id],
      );
      expect(handoffEvent.payload).toMatchObject({ capacityExhibits: [
        { documentId: latestEarnings.documentId, versionId: latestEarnings.versionId },
        { documentId: latestDebt.documentId, versionId: latestDebt.versionId },
      ] });
    } finally { await issuer.close(); vi.unstubAllEnvs(); }
    const replaced = await getIcWorkspace(ctxA, { icCaseId: controlled.candidateId, allowSupersededExhibit: true });
    await withdrawIcCase(ctxA, { icCaseId: controlled.candidateId, expectedVersion: Number(replaced.case.version) });
    const overCapacity = await rerun();
    const uncheckedRun = (modelVersionId: string) => createUnderwritingRun(ctxA, {
      investmentCaseId, modelVersionId, workId: work.workId,
      worldAt: new Date().toISOString(), idempotencyKey: randomUUID(),
      explicitInputs: Object.fromEntries(Object.entries(overCapacity.inputSnapshot.values).map(([key, input]) => [
        key, { value: input.value, truthClass: input.truthClass, provenance: input.provenance, reason: input.reason },
      ])) as Record<string, ExplicitUnderwritingInput>,
    });
    const unchecked = await uncheckedRun(idOf(legacyVersion));
    const legacyBlocked = await recommend(unchecked.id, true);
    await expect(observeCreatedCanonicalEffect(tenantA, legacyBlocked.effect)).resolves.toMatchObject({ outcome: "CONTINUE_DILIGENCE" });
    const checked = await rerun();
    await expect(observeCreatedCanonicalEffect(tenantA, legacyBlocked.effect)).resolves.toBeNull();
    expect(await getIcWorkspace(ctxA, { icCaseId: legacyBlocked.candidateId })).toMatchObject({
      case: { state: "BLOCKED" },
      debtCapacityHandoff: { supersededRunId: unchecked.id, amendedRunId: checked.id,
        headroom: "-20000000", amendmentVersionId: expect.not.stringMatching(currentSeller.versionId) },
      readiness: { votingEligible: false, decisionEligible: false },
    });
    const blockedWorkspace = await getIcWorkspace(ctxA, { icCaseId: legacyBlocked.candidateId });
    const duplicate = await uncheckedRun(idOf(legacyVersion));
    await expect.soft(selectPrimaryIcUnderwritingRun(ctxA, {
      icCaseId: legacyBlocked.candidateId, expectedCaseVersion: Number(blockedWorkspace.case.version),
      expectedPacketRevision: blockedWorkspace.packetRevision!.id, underwritingRunId: duplicate.id,
    })).rejects.toMatchObject({ code: "IC_RUN_POLICY_BLOCKED" });
    const correctedDefinition = {
        ...definition, modelVersion: "corrected-capacity",
        nodes: definition.nodes.map(node => node.kind === "expression" && node.id === "entry.debt_capacity" ? {
          ...node,
          dependencies: ["entry.seller_ebitda", "entry.maximum_leverage"],
          expression: { op: "multiply" as const, args: [
            { op: "ref" as const, nodeId: "entry.seller_ebitda" }, { op: "ref" as const, nodeId: "entry.maximum_leverage" },
          ] },
        } : node),
    };
    const correctedCapacityVersion = await createUnderwritingModelVersion(ctxA, {
      modelId: idOf(model), parentVersionId: idOf(version), definition: correctedDefinition,
    });
    const correctedCapacityRun = await uncheckedRun(idOf(correctedCapacityVersion));
    expect(correctedCapacityRun.result).toMatchObject({
      validity: "VALID", checks: [{ code: "DEBT_CAPACITY_EXCEEDED", passed: true }],
    });
    expect(correctedCapacityRun.inputSnapshot.values).toEqual(duplicate.inputSnapshot.values);
    const uncheckedReplacementVersion = await createUnderwritingModelVersion(ctxA, {
      modelId: idOf(model), parentVersionId: idOf(version),
      definition: { ...correctedDefinition, modelVersion: "unchecked-replacement",
        nodes: correctedDefinition.nodes.filter(node => node.id !== "check.entry.debt_capacity") },
    });
    const uncheckedReplacement = await uncheckedRun(idOf(uncheckedReplacementVersion));
    expect(uncheckedReplacement.result).toMatchObject({ validity: "VALID", checks: [] });
    expect(uncheckedReplacement.inputSnapshot.values).toEqual(duplicate.inputSnapshot.values);
    await expect(selectPrimaryIcUnderwritingRun(ctxA, {
      icCaseId: legacyBlocked.candidateId, expectedCaseVersion: Number(blockedWorkspace.case.version),
      expectedPacketRevision: blockedWorkspace.packetRevision!.id, underwritingRunId: uncheckedReplacement.id,
    })).rejects.toMatchObject({ code: "IC_RUN_POLICY_BLOCKED" });
    await expect.soft(selectPrimaryIcUnderwritingRun(ctxA, {
      icCaseId: legacyBlocked.candidateId, expectedCaseVersion: Number(blockedWorkspace.case.version),
      expectedPacketRevision: blockedWorkspace.packetRevision!.id, underwritingRunId: correctedCapacityRun.id,
    })).resolves.toMatchObject({ changed: true });
    const latestLegacy = await getIcWorkspace(ctxA, { icCaseId: legacyBlocked.candidateId });
    await withdrawIcCase(ctxA, { icCaseId: legacyBlocked.candidateId, expectedVersion: Number(latestLegacy.case.version) });

    const independentDefinition = { ...definition, modelKey: "independent-entry-analysis",
      nodes: definition.nodes.filter(node => node.id !== "check.entry.debt_capacity") };
    const independentModel = await createUnderwritingModel(ctxA, {
      investmentCaseId, modelKey: independentDefinition.modelKey, name: "Independent entry analysis",
    });
    const independentVersion = await createUnderwritingModelVersion(ctxA, {
      modelId: idOf(independentModel), definition: independentDefinition,
    });
    const independent = await uncheckedRun(idOf(independentVersion));
    const independentReview = await recommend(independent.id, true);
    await rerun();
    const review = await getIcWorkspace(ctxA, { icCaseId: independentReview.candidateId });
    expect.soft(review.case).toMatchObject({ state: "PREPARING", primaryUnderwritingRunId: independent.id });
    expect.soft(review.debtCapacityHandoff).toBeUndefined();
    const conflict = await put("Conflict", "Starting from seller adjusted EBITDA of 18, remove 2 of unsupported add-backs and 1 of nonrecurring income. Both adjustments reduce recurring earnings and are independent.");
    await expect(readCitedEntryInputs(ctxA, { ...input, sources: [currentSeller, conflict, currentDebt, mandate] })).rejects.toMatchObject({ code: "ENTRY_SOURCE_CONFLICT" });
  });

  afterAll(async () => {
    await closePool();
    await admin?.end();
    process.env.DATABASE_URL = SUPER_URL;
  });

  it("keeps P1/Core/P3 canonical ownership while persisting exact P4 identities", async () => {
    const owners = await admin.query<{ entity_type: string; source_table: string; writable_owner: string }>(
      `SELECT entity_type,source_table,writable_owner FROM finnor_os.canonical_truth_registry
       WHERE entity_type IN ('pe_investment_case','pe_assumption','document','evidence') ORDER BY entity_type`,
    );
    expect(owners.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ entity_type: "pe_assumption", writable_owner: "@finnor/private-equity" }),
      expect.objectContaining({ entity_type: "pe_investment_case", writable_owner: "@finnor/private-equity" }),
    ]));
    expect((await admin.query(
      "SELECT count(*)::int count FROM finnor_os.canonical_truth_registry WHERE entity_type LIKE 'underwriting%'",
    )).rows[0]?.count).toBe(0);
    const row = (await admin.query(
      `SELECT model.investment_case_id::text,version.model_id::text,version.semantic_hash,
              run.model_semantic_hash,run.input_hash,run.result_hash,run.engine_version,run.status,run.validity
       FROM finnor_os.underwriting_models model
       JOIN finnor_os.underwriting_model_versions version ON version.tenant_id=model.tenant_id AND version.model_id=model.id
       JOIN finnor_os.underwriting_runs run ON run.tenant_id=version.tenant_id AND run.model_version_id=version.id
       WHERE run.id=$1`,
      [baseRun.id],
    )).rows[0];
    expect(row).toMatchObject({
      investment_case_id: investmentCaseA,
      model_id: modelId,
      status: "SUCCEEDED",
      validity: "VALID",
    });
    expect(row.semantic_hash).toBe(row.model_semantic_hash);
    expect(row.input_hash).toBe(baseRun.inputSnapshot.semanticHash);
    expect(row.result_hash).toBe(baseRun.result.resultSemanticHash);
  });

  it("returns exact typed failures for a missing logical model, missing ModelVersion, and stored semantic-hash corruption", async () => {
    const missingModelConfig = structuredClone(config);
    missingModelConfig.modelVersion = "missing-logical-model-probe";
    await expect(createUnderwritingModelVersion(ctxA, {
      modelId: randomUUID(),
      definition: createStandardLboModel(missingModelConfig),
    })).rejects.toMatchObject({ code: "MODEL_NOT_FOUND" });

    await expect(prepareUnderwritingRun(ctxA, {
      investmentCaseId: investmentCaseA,
      modelVersionId: randomUUID(),
      worldAt: knownWorldAt,
      explicitInputs,
    })).rejects.toMatchObject({ code: "MODEL_VERSION_NOT_FOUND" });

    const originalHash = (await admin.query<{ semantic_hash: string }>(
      "SELECT semantic_hash FROM finnor_os.underwriting_model_versions WHERE id=$1",
      [modelVersionId],
    )).rows[0]!.semantic_hash;
    try {
      await admin.query("ALTER TABLE finnor_os.underwriting_model_versions DISABLE TRIGGER immutable_underwriting_history");
      await admin.query(
        "UPDATE finnor_os.underwriting_model_versions SET semantic_hash=$1 WHERE id=$2",
        [`sha256:${"f".repeat(64)}`, modelVersionId],
      );
      await admin.query("ALTER TABLE finnor_os.underwriting_model_versions ENABLE TRIGGER immutable_underwriting_history");
      await expect(prepareUnderwritingRun(ctxA, {
        investmentCaseId: investmentCaseA,
        modelVersionId,
        worldAt: knownWorldAt,
        explicitInputs,
      })).rejects.toMatchObject({ code: "MODEL_SEMANTIC_HASH_MISMATCH" });
    } finally {
      await admin.query("ALTER TABLE finnor_os.underwriting_model_versions DISABLE TRIGGER immutable_underwriting_history");
      await admin.query("UPDATE finnor_os.underwriting_model_versions SET semantic_hash=$1 WHERE id=$2", [originalHash, modelVersionId]);
      await admin.query("ALTER TABLE finnor_os.underwriting_model_versions ENABLE TRIGGER immutable_underwriting_history");
    }
  });

  it("resolves exact P1, EvidenceVersion, and P3 inputs without hindsight or missing-to-zero coercion", () => {
    expect(baseRun.result).toMatchObject({ status: "SUCCEEDED", validity: "VALID" });
    expect(baseRun.inputSnapshot.values["entry.enterprise_value"]).toMatchObject({
      value: "100",
      truthClass: "OBSERVED_FACT",
      status: "KNOWN",
      provenance: [expect.objectContaining({
        kind: "artifact_anchor",
        id: documentId,
        versionId: baseDocumentVersionId,
        anchorId: "cell:2!D10",
      })],
    });
    expect(baseRun.inputSnapshot.values["exit.adjustments"]).toMatchObject({
      value: "0",
      truthClass: "OBSERVED_FACT",
      status: "KNOWN",
      provenance: [expect.objectContaining({ kind: "evidence_version", id: evidenceVersionId })],
    });
    expect(baseRun.inputSnapshot.values["exit.multiple"]).toMatchObject({
      value: "5",
      truthClass: "CANONICAL_ASSUMPTION",
      status: "KNOWN",
      provenance: expect.arrayContaining([expect.objectContaining({ kind: "p1_assumption", id: assumptionId })]),
    });

    expect(noHindsightRun.result).toMatchObject({
      status: "FAILED",
      validity: "INCOMPLETE",
      failure: { code: "UNKNOWN_INPUT" },
    });
    expect(noHindsightRun.inputSnapshot.values["entry.enterprise_value"]).toMatchObject({
      value: null,
      status: "UNKNOWN",
      reason: "ARTIFACT_VERSION_NOT_KNOWN_AT_WORLD_AT_OR_NOT_VISIBLE",
    });
    expect(noHindsightRun.inputSnapshot.values["exit.adjustments"]).toMatchObject({
      value: null,
      status: "UNKNOWN",
      reason: "EVIDENCE_VERSION_NOT_KNOWN_AT_WORLD_AT_OR_NOT_VISIBLE",
    });
    expect(noHindsightRun.inputSnapshot.values["exit.multiple"]).toMatchObject({
      value: null,
      status: "UNKNOWN",
      reason: "NO_ASSUMPTION_VERSION_KNOWN_AT_WORLD_AT",
    });
  });

  it("reproduces an old world exactly after P1 truth changes and fails closed on an obsolete exact binding", async () => {
    expect(historicalReplay.inputSnapshot.semanticHash).toBe(baseRun.inputSnapshot.semanticHash);
    expect(historicalReplay.result.resultSemanticHash).toBe(baseRun.result.resultSemanticHash);
    expect(baseReplay).toMatchObject({ id: baseRun.id, replayed: true });
    expect(currentRun.result).toMatchObject({
      status: "FAILED",
      validity: "INCOMPLETE",
      failure: { code: "UNKNOWN_INPUT" },
    });
    expect(currentRun.inputSnapshot.values["exit.multiple"]).toMatchObject({
      value: null,
      truthClass: "CANONICAL_ASSUMPTION",
      status: "UNKNOWN",
      reason: "ASSUMPTION_SUPERSEDED_AT_WORLD_AT",
    });
    expect((await admin.query(
      "SELECT value::text,state FROM finnor_os.pe_assumptions WHERE tenant_id=$1 AND id=$2",
      [tenantA, replacementAssumptionId],
    )).rows[0]).toEqual({ value: "6", state: "active" });
  });

  it("keeps scenarios and sensitivity cells immutable, coherent, and pinned to exact Runs", async () => {
    expect(assumptionHistoryBeforeRevision).toBe(1);
    expect(scenarioRun.result.resultSemanticHash).not.toBe(baseRun.result.resultSemanticHash);
    expect(scenarioRun.inputSnapshot.values["exit.multiple"]).toMatchObject({
      value: "4",
      truthClass: "SCENARIO_OVERRIDE",
      status: "KNOWN",
    });
    expect(baseRun.inputSnapshot.values["exit.multiple"]).toMatchObject({ value: "5", truthClass: "CANONICAL_ASSUMPTION" });
    const pinnedReplay = await createUnderwritingRun(ctxA, {
      investmentCaseId: investmentCaseA, modelVersionId, scenarioId, baseRunId: baseRun.id,
      worldAt: knownWorldAt, idempotencyKey: `p4-pinned-replay-${randomUUID()}`,
    }) as PersistedRun;
    expect(pinnedReplay.inputSnapshot.semanticHash).toBe(scenarioRun.inputSnapshot.semanticHash);
    expect(pinnedReplay.result.resultSemanticHash).toBe(scenarioRun.result.resultSemanticHash);
    const detail = await getUnderwritingSensitivity(ctxA, sensitivityId) as { cells: Array<Record<string, unknown>>; complete: boolean; cellCount: number };
    expect(sensitivity).toMatchObject({ status: "SUCCEEDED", replayed: false });
    expect(detail).toMatchObject({ complete: true, cellCount: 3 });
    expect(detail.cells).toHaveLength(3);
    const grid = await getUnderwritingSensitivity(ctxA, sensitivityId, "grid") as typeof detail;
    expect(grid).toMatchObject({ complete: true, cellCount: 3, baseRunId: baseRun.id, id: sensitivityId });
    expect(grid.cells).toHaveLength(detail.cells.length);
    for (const [index, cell] of grid.cells.entries()) {
      const proof = detail.cells[index]!;
      const { outputs } = proof.result as { outputs: Record<string, unknown> };
      expect(cell).toMatchObject({
        runId: proof.runId, rowIndex: index, columnIndex: 0, runValidity: "VALID", runStatus: "SUCCEEDED",
        result: { outputs: { gross_sponsor_moic: outputs.gross_sponsor_moic, gross_sponsor_xirr: outputs.gross_sponsor_xirr } },
      });
      expect(cell).not.toHaveProperty("inputSnapshot");
    }
    const directory = process.env.FINNOR_UNDERWRITING_EVIDENCE_DIR;
    if (directory) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(resolve(directory, "sensitivity-grid.json"), JSON.stringify({ grid, baseOutputs: baseRun.result.outputs }), { mode: 0o600 });
    }
    expect(new Set(detail.cells.map((cell) => cell.runId)).size).toBe(3);
    expect(detail.cells.every((cell) => typeof cell.resultHash === "string" || typeof (cell.result as { resultSemanticHash?: string })?.resultSemanticHash === "string")).toBe(true);
  });

  it("uses exact SpreadsheetIR anchors, exposes mismatch, and recovers a P3-operation/P4-projection crash boundary", () => {
    expect(comparisonBeforeProjection).toMatchObject({
      runId: baseRun.id,
      documentId,
      documentVersionId: baseDocumentVersionId,
      status: "MISMATCH",
      comparisons: [expect.objectContaining({
        bindingId: outputBindingId,
        modelNodeId: "output.transaction.entry_enterprise_value",
        anchorId: "cell:2!D5",
        modelValue: "100",
        artifactValue: "25",
        status: "MISMATCH",
      })],
    });
    expect(projection).toMatchObject({
      id: projectionId,
      run_id: baseRun.id,
      document_id: documentId,
      base_version_id: baseDocumentVersionId,
      result_version_id: projectedDocumentVersionId,
      status: "SUCCEEDED",
      replayed: false,
    });
    expect(projection.comparisons).toEqual([
      expect.objectContaining({ status: "MATCH", modelValue: "100", artifactValue: "100" }),
    ]);
    expect(versionCountAfterRecoveredProjection).toBe(versionCountBeforeRecoveredProjection);
    expect(projectionReplay).toMatchObject({ id: projectionId, replayed: true });
  });

  it("enforces FORCE RLS and tenant isolation on every P4 tenant relation", async () => {
    const catalog = await admin.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean; policies: number }>(
      `SELECT relation.relname,relation.relrowsecurity,relation.relforcerowsecurity,
              (SELECT count(*)::int FROM pg_policies policy
                WHERE policy.schemaname='finnor_os' AND policy.tablename=relation.relname AND policy.policyname='tenant_isolation') policies
       FROM pg_class relation JOIN pg_namespace namespace ON namespace.oid=relation.relnamespace
       WHERE namespace.nspname='finnor_os' AND relation.relname=ANY($1::text[]) ORDER BY relation.relname`,
      [P4_TABLES],
    );
    expect(catalog.rows).toHaveLength(P4_TABLES.length);
    expect(catalog.rows.every((row) => row.relrowsecurity && row.relforcerowsecurity && row.policies === 1)).toBe(true);
    for (const table of P4_TABLES) {
      const visible = await tenantQuery<{ count: number }>(tenantA, ownerA, `SELECT count(*)::int count FROM finnor_os.${table} WHERE tenant_id=$1`, [tenantA]);
      const hidden = await tenantQuery<{ count: number }>(tenantB, ownerB, `SELECT count(*)::int count FROM finnor_os.${table} WHERE tenant_id=$1`, [tenantA]);
      expect(visible.rows[0]!.count, `${table} should contain tenant A proof data`).toBeGreaterThan(0);
      expect(hidden.rows[0]!.count, `${table} leaked tenant A rows`).toBe(0);
    }
    await expect(getUnderwritingRun(ctxB, baseRun.id)).rejects.toMatchObject({ code: "PE_ENTITY_NOT_FOUND" });
    await expect(tenantQuery(
      tenantB,
      ownerB,
      `INSERT INTO finnor_os.underwriting_models(tenant_id,investment_case_id,model_key,name,created_by)
       VALUES($1,$2,'cross_tenant_probe','must fail',$3)`,
      [tenantA, investmentCaseA, ownerB],
    )).rejects.toMatchObject({ code: "42501" });
  });

  it("enforces database immutability on every P4 relation", async () => {
    const rowIds: Record<(typeof P4_TABLES)[number], string> = {
      underwriting_models: modelId,
      underwriting_model_versions: modelVersionId,
      underwriting_model_input_bindings: String((await admin.query(
        "SELECT id FROM finnor_os.underwriting_model_input_bindings WHERE tenant_id=$1 AND model_version_id=$2 ORDER BY input_node_id LIMIT 1",
        [tenantA, modelVersionId],
      )).rows[0]!.id),
      underwriting_scenarios: scenarioId,
      underwriting_runs: baseRun.id,
      underwriting_sensitivities: sensitivityId,
      underwriting_sensitivity_cells: String((await admin.query(
        "SELECT id FROM finnor_os.underwriting_sensitivity_cells WHERE tenant_id=$1 AND sensitivity_id=$2 ORDER BY row_index,column_index LIMIT 1",
        [tenantA, sensitivityId],
      )).rows[0]!.id),
      underwriting_artifact_bindings: outputBindingId,
      underwriting_artifact_projections: projectionId,
    };
    for (const table of P4_TABLES) {
      const timestampColumn = table === "underwriting_runs" ? "computed_at" : "created_at";
      await expectRejectedQuery(
        () => admin.query(`UPDATE finnor_os.${table} SET ${timestampColumn}=${timestampColumn} WHERE id=$1`, [rowIds[table]]),
        /underwriting history is immutable/i,
        `${table} accepted an UPDATE`,
      );
    }
    await expectRejectedQuery(
      () => admin.query("DELETE FROM finnor_os.underwriting_runs WHERE id=$1", [baseRun.id]),
      /underwriting history is immutable/i,
      "underwriting_runs accepted a DELETE",
    );
  });

  it("rejects corrupted prepared results and converges retry-after-commit without partial completed rows", async () => {
    const prepared = await prepareUnderwritingRun(ctxA, {
      investmentCaseId: investmentCaseA,
      modelVersionId,
      worldAt: knownWorldAt,
      explicitInputs,
    });
    const calculated = executeUnderwritingModel(prepared.compiled, prepared.baseSnapshot, prepared.scenario);
    const output = calculated.outputs["output.transaction.entry_enterprise_value"]!;
    const tampered: UnderwritingRunResult = {
      ...calculated,
      outputs: {
        ...calculated.outputs,
        "output.transaction.entry_enterprise_value": { ...output, value: decimal("999") },
      },
    };
    const corruptKey = `p4-corrupt-${randomUUID()}`;
    await expect(persistPreparedUnderwritingRun(ctxA, {
      prepared,
      result: tampered,
      idempotencyKey: corruptKey,
    })).rejects.toMatchObject({ code: "RESULT_SEMANTIC_HASH_MISMATCH" });
    expect((await admin.query(
      "SELECT count(*)::int count FROM finnor_os.underwriting_runs WHERE tenant_id=$1 AND idempotency_key=$2",
      [tenantA, corruptKey],
    )).rows[0]?.count).toBe(0);

    const replayKey = `p4-after-commit-${randomUUID()}`;
    const persistenceStarted = performance.now();
    const first = await persistPreparedUnderwritingRun(ctxA, { prepared, result: calculated, idempotencyKey: replayKey });
    const persistenceLatencyMs = performance.now() - persistenceStarted;
    const replay = await persistPreparedUnderwritingRun(ctxA, { prepared, result: calculated, idempotencyKey: replayKey });
    expect(first).toMatchObject({ replayed: false });
    expect(replay).toMatchObject({ id: first.id, replayed: true });
    expect((await admin.query(
      "SELECT count(*)::int count FROM finnor_os.underwriting_runs WHERE tenant_id=$1 AND idempotency_key=$2",
      [tenantA, replayKey],
    )).rows[0]?.count).toBe(1);
    expect(runServiceLatencyMs).toBeLessThan(2_000);
    expect(persistenceLatencyMs).toBeLessThan(1_000);
    expect(artifactProjectionLatencyMs).toBeLessThan(5_000);
    console.info("P4_INTEGRATION_BENCHMARK " + JSON.stringify({
      runServiceLatencyMs,
      persistenceLatencyMs,
      artifactProjectionLatencyMs,
    }));
  });

  it("provides deterministic explanations, diffs, and bounded audit events", async () => {
    const explanation = await explainUnderwritingOutput(ctxA, baseRun.id, "gross_sponsor_moic");
    expect(explanation).toMatchObject({ nodeId: "gross_sponsor_moic" });
    expect(JSON.stringify(explanation)).toContain("entry.enterprise_value");
    const runDiff = await compareUnderwritingRuns(ctxA, baseRun.id, scenarioRun.id);
    expect(runDiff).toMatchObject({
      modelVersionChanged: false,
      scenarioIdentityChanged: true,
      causalAttribution: "DEPENDENCY_GRAPH",
      changedInputs: { "exit.multiple": expect.any(Object) },
    });
    expect(await compareUnderwritingModelVersions(ctxA, modelVersionId, modelVersionId)).toMatchObject({
      leftSemanticHash: expect.any(String),
      rightSemanticHash: expect.any(String),
      changedNodeIds: [],
      addedNodeIds: [],
      removedNodeIds: [],
      financialConventionChanged: false,
      runtimeConventionChanged: false,
    });
    const workspace = await listUnderwritingWorkspace(ctxA, investmentCaseA) as { runs: unknown[]; artifactBindings: unknown[]; artifactProjections: unknown[] };
    expect(workspace.runs.length).toBeGreaterThanOrEqual(8);
    expect(workspace.artifactBindings).toHaveLength(1);
    expect(workspace.artifactProjections).toHaveLength(1);
    const events = await admin.query<{ event_type: string; bytes: number; payload: Record<string, unknown> }>(
      `SELECT event_type,octet_length(payload::text)::int bytes,payload FROM finnor_os.business_events
       WHERE tenant_id=$1 AND event_type LIKE 'underwriting_%' ORDER BY occurred_at,id`,
      [tenantA],
    );
    expect(events.rows.map((row) => row.event_type)).toEqual(expect.arrayContaining([
      "underwriting_model_version_created",
      "underwriting_run_completed",
      "underwriting_run_invalid",
      "underwriting_sensitivity_completed",
      "underwriting_projection_created",
    ]));
    expect(events.rows.every((row) => row.bytes < 2_048)).toBe(true);
    expect(JSON.stringify(events.rows)).not.toContain("inputSnapshot");
    expect(JSON.stringify(events.rows)).not.toContain("sponsorCashFlows");
  });

  it("rejects exact cross-tenant P1 Assumption, EvidenceVersion, and P3 bindings at service/database boundaries", async () => {
    const foreignModel = await createUnderwritingModel(ctxB, {
      investmentCaseId: investmentCaseB,
      modelKey: "standard_lbo_v1",
      name: "Foreign P4 model",
    });
    const foreignAssumptionConfig = structuredClone(config);
    foreignAssumptionConfig.modelVersion = "foreign-assumption-probe";
    foreignAssumptionConfig.inputBindings = {
      "exit.multiple": { kind: "p1_assumption", assumptionId },
    };
    await expect(createUnderwritingModelVersion(ctxB, {
      modelId: idOf(foreignModel),
      definition: createStandardLboModel(foreignAssumptionConfig),
    })).rejects.toBeTruthy();
    expect((await admin.query(
      "SELECT count(*)::int count FROM finnor_os.underwriting_model_versions WHERE tenant_id=$1 AND model_id=$2",
      [tenantB, idOf(foreignModel)],
    )).rows[0]?.count).toBe(0);

    const foreignEvidenceSource = await createEvidenceSource(tenantB, {
      sourceKey: `p4-foreign-evidence-${randomUUID()}`,
      sourceType: "underwriting_fixture",
      title: "Foreign evidence must remain tenant-isolated",
    });
    const foreignEvidence = await appendEvidenceVersion(tenantB, foreignEvidenceSource.id, {
      content: "Cross-tenant evidence probe",
      snapshot: { exit: { adjustments: "0" } },
      asOf: new Date(),
      retrievedAt: new Date(),
    });
    const foreignEvidenceConfig = structuredClone(config);
    foreignEvidenceConfig.modelVersion = "foreign-evidence-probe";
    foreignEvidenceConfig.inputBindings = {
      "exit.adjustments": {
        kind: "evidence_version",
        evidenceVersionId: foreignEvidence.versionId,
        valuePath: "exit.adjustments",
      },
    };
    await expect(createUnderwritingModelVersion(ctxA, {
      modelId,
      definition: createStandardLboModel(foreignEvidenceConfig),
    })).rejects.toBeTruthy();

    const validForeignConfig = structuredClone(config);
    validForeignConfig.modelVersion = "foreign-valid-model";
    validForeignConfig.inputBindings = {};
    const validForeignVersion = await createUnderwritingModelVersion(ctxB, {
      modelId: idOf(foreignModel),
      definition: createStandardLboModel(validForeignConfig),
    });
    await expect(createUnderwritingArtifactBinding(ctxB, {
      investmentCaseId: investmentCaseB,
      modelVersionId: idOf(validForeignVersion),
      documentId,
      documentVersionId: baseDocumentVersionId,
      direction: "output",
      bindingMode: "compare_only",
      modelNodeId: "output.transaction.entry_enterprise_value",
      anchorId: "cell:2!D5",
      anchorHash: "0".repeat(64),
      comparisonPolicy: { mode: "EXACT_DECIMAL" },
    })).rejects.toBeTruthy();
  });

  it("runs a governed Work-scoped downside Scenario through the durable action and verifies its receipt", async () => {
    const roleId = randomUUID();
    const policyId = randomUUID();
    await admin.query("INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES($1,$2,$3,$4)",
      [roleId, tenantA, `p4-underwriting-${randomUUID()}`, "P4 Underwriting Test Authority"]);
    await admin.query("INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope) VALUES($1,$2,$3,$4::jsonb)",
      [tenantA, ownerA, roleId, JSON.stringify({ kind: "tenant" })]);
    await admin.query(`INSERT INTO finnor_os.role_authority_grants
      (tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required)
      VALUES($1,$2,'*','*','allow','high',false)`, [tenantA, roleId]);
    if (plannerMemo) await configureAgentProfile(tenantA, createDefaultPluginRegistry(), {
      key: "p4-committee-planner", name: "Committee memo planner", actor: ctxA.auth,
      capabilityGrants: [
        { kind: "action", capability: "select_ic_underwriting_run" },
        { kind: "action", capability: "create_ic_memo_draft" },
        { kind: "action", capability: "select_ic_memo_version" },
        { kind: "check", capability: "check:objective_success" },
      ],
      autonomyLimits: { maxActions: 4, maxQueries: 11, maxReplans: 8, maxPlannerCalls: 8, maxWallClockMs: 120_000 },
    });
    await admin.query(`INSERT INTO finnor_os.domain_policies
      (id,tenant_id,action_type,policy,requires_confirmation,confirmation_template,version,effective_from)
      VALUES($1,$2,'create_underwriting_run','{}'::jsonb,false,NULL,1,now())`, [policyId, tenantA]);
    await admin.query(`INSERT INTO finnor_os.domain_policy_revisions
      (id,tenant_id,policy_id,action_type,version,policy,requires_confirmation,confirmation_template,effective_from)
      VALUES($1,$2,$3,'create_underwriting_run',1,'{}'::jsonb,false,NULL,now())`, [randomUUID(), tenantA, policyId]);

    const instruction = "Stress the exact exit multiple, record a new Underwriting Run and prepare an Investment Committee working memo.";
    const work = await receiveWork({
      tenantId: tenantA, userId: ownerA, channel: "console",
      instruction,
      idempotencyKey: `p4-governed-run-${randomUUID()}`,
    });
    await attachWorkToDealGraph(ctxA, {
      dealId: dealA, workId: work.workId,
      entities: [{ entityType: "pe_deal", entityId: dealA, relationship: "about" }],
    });
    const orchestrator = new FinnorOrchestrator();
    const objective = await orchestrator.startObjective(instruction, ctxA.auth, {
      channel: "console", workId: work.workId, workInputId: work.workInputId, instructionId: work.instructionId,
      deferInitialIteration: true,
    });
    expect(objective.workId).toBe(work.workId);
    const drafted = await orchestrator.draftKnownAction("create_underwriting_run", {
      dealId: dealA, investmentCaseId: investmentCaseA, modelVersionId, baseRunId: baseRun.id,
      scenario: { name: "Governed exit multiple downside", overrides: [
        { nodeId: "exit.multiple", value: "3.75", reason: "Test a lower exit multiple against the pinned base Run." },
      ] },
    }, tenantA, { workId: work.workId, initiatedBy: ownerA, source: "p4-governed-integration" });
    expect(drafted.result).toMatchObject({ status: "success", output: { durableWorkerExecution: true, queued: true } });
    const executed = await driveDurableAction(tenantA, drafted.action.id);
    expect(executed, JSON.stringify(executed)).toMatchObject({ status: "success", output: {
      canonicalMutationOwner: "createUnderwritingRun", canonicalObserved: true, verified: true,
      workAttachment: "underwriting_run_work_id",
    } });
    const result = executed.output.canonicalState as Record<string, unknown>;
    expect(result).toMatchObject({ workId: work.workId, investmentCaseId: investmentCaseA,
      modelVersionId, status: "SUCCEEDED", validity: "VALID" });
    expect(typeof result.scenarioId).toBe("string");
    const readback = await getUnderwritingRun(ctxA, String(result.id));
    expect(readback).toMatchObject({ workId: work.workId, scenarioId: result.scenarioId,
      resultHash: result.resultHash });
    const period = Object.keys(values.operating.revenue!)[0]!;
    const liquidityTrial = async (minimum: string, revenue: string) => {
      const trialWork = await receiveWork({
        tenantId: tenantA, userId: ownerA, channel: "console",
        instruction: "Evaluate the minimum cash requirement for the same deal.", idempotencyKey: randomUUID(),
      });
      await attachWorkToDealGraph(ctxA, {
        dealId: dealA, workId: trialWork.workId,
        entities: [{ entityType: "pe_deal", entityId: dealA, relationship: "about" }],
      });
      const candidate = await orchestrator.draftKnownAction("create_underwriting_run", {
        dealId: dealA, investmentCaseId: investmentCaseA, modelVersionId, baseRunId: baseRun.id,
        scenario: { name: "Committee liquidity check", overrides: [
          { nodeId: "cash.minimum", value: minimum, reason: "Test the stated cash floor." },
          { nodeId: "operating.revenue_explicit", value: { [period]: revenue }, reason: "Keep the comparison on the same revenue input." },
        ] },
      }, tenantA, { workId: trialWork.workId, initiatedBy: ownerA, source: "p4-governed-integration" });
      expect(candidate.result).toMatchObject({ status: "success", output: { queued: true } });
      const execution = await driveDurableAction(tenantA, candidate.action.id);
      const { rows } = await admin.query<{ id: string; status: string; validity: string; failure_code: string | null }>(
        `SELECT id, status, validity, failure_code FROM finnor_os.underwriting_runs
          WHERE tenant_id=$1 AND work_id=$2 AND idempotency_key=$3`, [tenantA, trialWork.workId, candidate.action.id],
      );
      expect(rows).toHaveLength(1);
      const { id, ...outcome } = rows[0]!;
      return { id, outcome: { execution: execution.status, ...outcome } };
    };
    const debt = values.debt.term!;
    expect([values.entry.minimumCashFunding, values.operating.capex![period], values.operating.openingNwc,
      values.operating.nwc![period], values.operating.cashTaxRates[period], debt.fixedRate, debt.mandatoryAmortizationRate,
      values.operating.otherCashAdjustments[period], values.interimDistributions[period]])
      .toEqual(Array(9).fill("0"));
    expect(config.debtTranches.map(tranche => tranche.kind)).toEqual(["term"]);
    const cashBeforeSweep = BigInt(values.operating.ebitda![period]!);
    expect(cashBeforeSweep).toBe(20n);
    expect(19n <= cashBeforeSweep).toBe(true);
    expect(21n <= cashBeforeSweep).toBe(false);
    const eligibleTrial = await liquidityTrial("19", "100");
    expect(eligibleTrial.outcome).toMatchObject({ execution: "success", status: "SUCCEEDED", validity: "VALID" });
    expect((await liquidityTrial("19", "101")).outcome).toEqual(eligibleTrial.outcome);
    const blockedTrial = await liquidityTrial("21", "100");
    expect(blockedTrial.outcome).toMatchObject({
      execution: "failure", status: "FAILED", validity: "INCOMPLETE", failure_code: "LIQUIDITY_SHORTFALL",
    });
    const receipt = await admin.query<{ finalized: boolean; verified: boolean; failed: boolean }>(
      `SELECT finalized_at IS NOT NULL finalized,
              verification->>'state'='verified' verified,
              failure IS NOT NULL failed
         FROM finnor_os.decision_receipts
        WHERE tenant_id=$1 AND domain_action_id=$2 ORDER BY created_at DESC LIMIT 1`,
      [tenantA, drafted.action.id],
    );
    expect(receipt.rows[0]).toEqual({ finalized: true, verified: true, failed: false });

    await activateInvestmentCase(ctxA, { investmentCaseId: investmentCaseA, expectedVersion: 1 });
    const committeeOrgUnitId = randomUUID();
    await admin.query(
      "INSERT INTO finnor_os.org_units(id,tenant_id,unit_key,name,kind,active) VALUES($1,$2,$3,'Investment Committee','team',true)",
      [committeeOrgUnitId, tenantA, `ic-${committeeOrgUnitId}`],
    );
    await admin.query(`INSERT INTO finnor_os.domain_policies
      (id,tenant_id,action_type,policy,requires_confirmation,version,effective_from)
      VALUES($1,$2,'create_ic_memo_draft','{}'::jsonb,false,1,now())`,
      [randomUUID(), tenantA]);
    await admin.query(`INSERT INTO finnor_os.domain_policy_revisions
      (id,tenant_id,policy_id,action_type,version,policy,requires_confirmation,effective_from)
      SELECT $1,tenant_id,id,action_type,version,policy,requires_confirmation,effective_from
        FROM finnor_os.domain_policies WHERE tenant_id=$2 AND action_type='create_ic_memo_draft'`,
      [randomUUID(), tenantA]);

    const peer = randomUUID();
    await admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role,status,display_name) VALUES($1,$2,$3,'owner','active','P4 Peer')",
      [peer, tenantA, `p4-peer-${peer}@test.invalid`]);
    const http = await browserHttpFixture(admin, tenantA, ownerA, peer);
    try {
      const configured = await http.request("private-equity/ic/committee-configurations", {
        committeeOrgUnitId, policyRevisionId, idempotencyKey: randomUUID(),
        members: [{ employeeId: ownerA, memberRole: "CHAIR", chair: true, votingEligible: true,
          effectiveFrom: new Date(Date.now() - 60_000).toISOString() }],
      });
      expect(configured.status, JSON.stringify(configured.body)).toBe(201);
      const opened = await http.request("private-equity/ic/cases", {
        dealId: dealA, investmentCaseId: investmentCaseA, committeeConfigVersionId: configured.body.config.id,
        primaryUnderwritingRunId: plannerMemo ? baseRun.id : result.id, workId: work.workId, idempotencyKey: randomUUID(),
      });
      expect(opened.status, JSON.stringify(opened.body)).toBe(201);
      const icCaseId = opened.body.row.id;
      const casePath = `private-equity/ic/cases/${icCaseId}`;
      const draftCase = await http.read(casePath);
      expect(draftCase.status, JSON.stringify(draftCase.body)).toBe(200);
      const refusedRun = await http.request(`${casePath}/underwriting-run`, {
        expectedCaseVersion: draftCase.body.case.version, expectedPacketRevision: draftCase.body.packetRevision.id,
        underwritingRunId: blockedTrial.id,
      });
      expect(refusedRun.status, JSON.stringify(refusedRun.body)).toBe(422);
      expect(refusedRun.body.code).toBe("IC_RUN_POLICY_BLOCKED");
      const afterRefusal = await http.read(casePath);
      expect(afterRefusal.body).toMatchObject({
        case: { version: draftCase.body.case.version, primaryUnderwritingRunId: draftCase.body.case.primaryUnderwritingRunId },
        packetRevision: { id: draftCase.body.packetRevision.id },
      });
      const preparing = await http.request(`${casePath}/begin-preparation`, {
        expectedVersion: draftCase.body.case.version, expectedPacketRevision: draftCase.body.packetRevision.id,
      });
      expect(preparing.status, JSON.stringify(preparing.body)).toBe(200);
      const sources: Array<{ title: string; documentId: string; versionId: string; sha256: string }> = [];
      if (committeeSources) {
        for (const [title, path, admitted] of [
          ["Management financials", "management/financials.xlsx", true],
          ["Quality of earnings", "qoe/financials.pdf", true],
          ["Investigation-only report", "qoe/financials.pdf", false],
        ] as const) {
          const source = await ingestArtifact(actorA, {
            title, origin: "manual_upload", bytes: readFileSync(resolve(committeeSources, path)),
          });
          const anchor = source.ir.nodes.find(node => node.kind === "cell" || node.kind === "page");
          if (!anchor) throw new Error("Committee source has no anchor");
          await bindArtifact(actorA, source.documentId, {
            versionId: source.version.id, anchorId: anchor.id, anchorHash: anchor.hash, targetKind: "canonical_entity",
            targetEntityType: admitted ? "pe_ic_case" : "external_organization", targetId: admitted ? icCaseId : targetA,
          });
          if (admitted) {
            await attachCanonicalDocument(ctxA, {
              dealId: dealA, entity: { entityType: "pe_ic_case", entityId: icCaseId },
              documentId: source.documentId, linkRole: "governing",
            });
          }
          sources.push({ title, documentId: source.documentId, versionId: source.version.id, sha256: source.version.byte_sha256 });
        }
      }
      const output = process.env.FINNOR_IC_MEMO_EVIDENCE_DIR;
      if (output) await mkdir(output, { recursive: true, mode: 0o700 });
      const selectionInput = {
        artifactRole: "MEMO", underwritingRunId: result.id, evidenceCutoffAt: new Date().toISOString(),
      };
      let readCase = await http.read(casePath);
      expect(readCase.status).toBe(200);
      if (!plannerMemo) {
        const memoDraft = await orchestrator.draftKnownAction("create_ic_memo_draft", {
          dealId: dealA, icCaseId, expectedCaseVersion: preparing.body.row.version, title: "P4 investment review",
        }, tenantA, { workId: work.workId, initiatedBy: ownerA, source: "p4-governed-integration" });
        expect(memoDraft.result).toMatchObject({ status: "success", output: { durableWorkerExecution: true, queued: true } });
        const memo = await driveDurableAction(tenantA, memoDraft.action.id);
        const effect = await admin.query(
          "SELECT status, effect, observed_result, verification FROM finnor_os.business_effects WHERE tenant_id=$1 AND domain_action_id=$2",
          [tenantA, memoDraft.action.id],
        );
        if (output) {
          await mkdir(output, { recursive: true, mode: 0o700 });
          await writeFile(resolve(output, "memo-effect.json"), JSON.stringify(effect.rows, null, 2), { mode: 0o600 });
        }
        expect(memo, JSON.stringify(memo)).toMatchObject({ status: "success", output: { verified: true } });
        const state = memo.output.canonicalState as Record<string, unknown>;
        const versionId = String(state.documentVersionId);
        const downloaded = await http.readResponse(`documents/${state.documentId}`, { versionId });
        expect(downloaded.status).toBe(200);
        expect(downloaded.headers.get("content-disposition")).toBe('attachment; filename="P4 investment review.docx"');
        const bytes = Buffer.from(await downloaded.arrayBuffer());
        expect(effect.rows).toMatchObject([{ status: "verified", verification: { state: "verified", observed: {
          icCaseId, underwritingRunId: result.id, documentId: state.documentId, documentVersionId: versionId,
          byteSha256: createHash("sha256").update(bytes).digest("hex"),
        } } }]);
        const xml = new OfficePackage(bytes).text("word/document.xml");
        const exactSource = await http.readResponse(`documents/${documentId}`, { versionId: baseDocumentVersionId });
        expect(exactSource.status).toBe(200);
        expect(Buffer.from(await exactSource.arrayBuffer())).toEqual(readFileSync(CORPUS));
        const untrusted = await http.request(casePath, undefined, "invalid", http.origin, "GET");
        expect(untrusted.status).toBe(401);
        readCase = await http.read(casePath);
        expect(readCase.status, JSON.stringify(readCase.body)).toBe(200);
        const initialSelection = {
          ...selectionInput, expectedCaseVersion: preparing.body.row.version,
          expectedPacketRevision: readCase.body.packetRevision.id,
          documentId: state.documentId, documentVersionId: versionId,
        };
        const sourceCompleteness = committeeSources ? "CONFLICTING" : "INCOMPLETE";
        if (committeeSources) {
          const promotion = await http.request(`${casePath}/memos`, {
            ...initialSelection, sourceCompleteness: "COMPLETE", idempotencyKey: randomUUID(),
          });
          if (output) {
            await writeFile(resolve(output, "investment-review.docx"), bytes, { mode: 0o600 });
            await writeFile(resolve(output, "committee-sources.json"), JSON.stringify({ sources, promotion }, null, 2), { mode: 0o600 });
          }
          expect(promotion.status, JSON.stringify(promotion.body)).toBe(409);
          expect(promotion.body.code).toBe("IC_MEMO_SOURCE_COMPLETENESS_CONFLICT");
          expect(state.sourceCompleteness).toBe("CONFLICTING");
          expect(xml).toContain("USD 18,000,000");
          expect(xml).toContain("USD 20,000,000");
          expect(xml).toContain("USD 2,000,000");
          expect(xml).toContain("Financials!C2");
          expect(xml).toContain("page 1");
          for (const source of sources.slice(0, 2)) {
            expect(xml).toContain(`document_version:${source.versionId}`);
            expect(xml).toContain(source.sha256);
          }
          expect(xml).not.toContain("Investigation-only report");
          expect(xml).not.toContain(sources[2]!.versionId);
        }
        const selection = await http.request(`${casePath}/memos`, {
          ...initialSelection, sourceCompleteness, idempotencyKey: randomUUID(),
        });
        expect(selection.status, JSON.stringify(selection.body)).toBe(201);
        readCase = await http.read(casePath);
        expect(readCase.status).toBe(200);
        expect(readCase.body).toMatchObject({
          case: { state: "PREPARING", primaryUnderwritingRunId: result.id },
          memo: { documentVersionId: versionId, underwritingRunId: result.id, sourceCompleteness },
        });
        if (output) {
          await writeFile(resolve(output, "investment-review.docx"), bytes, { mode: 0o600 });
          await writeFile(resolve(output, "underwriting-source.xlsx"), readFileSync(CORPUS), { mode: 0o600 });
          await writeFile(resolve(output, "owner-readback.json"), JSON.stringify({
            inputs: { tenantA, workId: work.workId, objectiveLoopId: objective.objectiveLoopId, dealA, investmentCaseA, documentId, baseDocumentVersionId },
            underwriting: readback, draft: memo, selectedCase: readCase.body, http: http.observed,
          }, null, 2), { mode: 0o600 });
        }

        expect(xml).toContain("Entry valuation and funding");
        expect(xml).toContain("Entry enterprise value · USD 100.");
        expect(xml).toContain(`document_version:${baseDocumentVersionId}`);
        expect(xml).toContain("cell:2!D10");
      }
      if (committeeSources) {
        const fixture = firstGoldenLbo();
        const modelConfig: StandardLboModelConfig = {
          ...fixture.config, modelKey: "committee_ebitda", modelVersion: "committee-ebitda-v1",
          entryValuationMethod: "metric_multiple", entryValuationMetric: "EBITDA", inputBindings: {},
        };
        const definition = createStandardLboModel(modelConfig);
        const model = await createUnderwritingModel(ctxA, {
          investmentCaseId: investmentCaseA, modelKey: definition.modelKey, name: "Committee EBITDA sensitivity",
        });
        const modelVersion = await createUnderwritingModelVersion(ctxA, { modelId: idOf(model), definition });
        const scenarioModelVersionId = idOf(modelVersion);
        const valuationWorldAt = new Date().toISOString();
        const inputValues = fixtureExplicitInputs(modelConfig, {
          ...fixture.inputs, investmentCaseId: investmentCaseA, worldAt: valuationWorldAt,
          entry: { ...fixture.inputs.entry, metricValue: decimal("20"), multiple: decimal("8") },
        }, new Set());
        for (const node of definition.nodes) {
          const input = inputValues[node.id];
          if (!input || node.kind !== "input" || node.unit !== "money" || input.value === null) continue;
          input.value = typeof input.value === "string" ? mul(input.value, "1000000")
            : typeof input.value === "object" ? Object.fromEntries(
              Object.entries(input.value).map(([period, value]) => [period, mul(String(value), "1000000")]),
            ) : input.value;
        }
        const scenarioBase = await createUnderwritingRun(ctxA, {
          investmentCaseId: investmentCaseA, modelVersionId: scenarioModelVersionId, worldAt: valuationWorldAt,
          idempotencyKey: randomUUID(), explicitInputs: inputValues,
        });
        expect(scenarioBase.result).toMatchObject({ status: "SUCCEEDED", validity: "VALID" });

        const scenarioPayload = {
          dealId: dealA, investmentCaseId: investmentCaseA, modelVersionId: scenarioModelVersionId, baseRunId: scenarioBase.id,
        };
        const actionContext = { workId: work.workId, initiatedBy: ownerA, source: "p4-governed-integration" };
        const alternatives: Array<Record<string, unknown> & { id: string; scenarioId: string }> = [];
        for (const [index, ebitda, enterpriseValue] of [[0, "20000000", "160000000"], [1, "18000000", "144000000"]] as const) {
          const source = sources[index]!;
          const candidate = await orchestrator.draftKnownAction("create_underwriting_run", {
            ...scenarioPayload, committeeEbitda: { icCaseId, documentVersionId: source.versionId, periodEnd: "2025-12-31" },
          }, tenantA, actionContext);
          if (output) await writeFile(resolve(output, `scenario-draft-${index}.json`), JSON.stringify(candidate, null, 2), { mode: 0o600 });
          expect(candidate.result).toMatchObject({ status: "success", output: { durableWorkerExecution: true, queued: true } });
          const executed = await driveDurableAction(tenantA, candidate.action.id);
          expect(executed, JSON.stringify(executed)).toMatchObject({ status: "success", output: { verified: true } });
          const run = await http.read(`underwriting/runs/${(executed.output.canonicalState as Record<string, unknown>).id}`);
          expect(run.status, JSON.stringify(run.body)).toBe(200);
          expect(run.body).toMatchObject({
            workId: work.workId, modelVersionId: scenarioModelVersionId, status: "SUCCEEDED", validity: "VALID",
            inputSnapshot: { values: { "entry.metric_value": {
              value: ebitda, truthClass: "SCENARIO_OVERRIDE",
              provenance: [{ kind: "committee_financial_assertion", id: source.documentId,
                versionId: source.versionId, byteSha256: source.sha256, committeeCaseId: icCaseId }],
            } } },
            result: { outputs: { "output.transaction.entry_enterprise_value": { value: enterpriseValue, currency: "USD" } } },
          });
          alternatives.push({ ...run.body, id: idOf(run.body), scenarioId: idOf(run.body, "scenarioId") });
        }
        const [managementRun, qoeRun] = alternatives;
        if (!managementRun || !qoeRun) throw new Error("Both Committee scenarios are required");
        expect(managementRun.scenarioId).not.toBe(qoeRun.scenarioId);
        const comparisonInput = {
          dealId: dealA, icCaseId, expectedCaseVersion: readCase.body.case.version,
          title: "Committee EBITDA alternatives", alternativeRunIds: [managementRun.id, qoeRun.id],
        };
        if (output && plannerMemo) await writeFile(resolve(output, "planner-inputs.json"), JSON.stringify({
          instruction, workId: work.workId, objectiveLoopId: objective.objectiveLoopId, caseId: icCaseId,
          primaryRunId: result.id, alternativeRunIds: comparisonInput.alternativeRunIds,
        }, null, 2), { mode: 0o600 });
        const planAction = async (actionType: string) => {
          const observations = [];
          for (let iteration = 0; iteration < 8; iteration++) {
            const outcome = await orchestrator.runObjectiveIteration({ tenantId: tenantA, workId: work.workId, objectiveLoopId: objective.objectiveLoopId });
            const actions = await admin.query<{ id: string; status: string; payload: Record<string, unknown>; effect_hash: string | null }>(
              `SELECT action.id, action.status, action.payload, effect.semantic_hash AS effect_hash
                 FROM finnor_os.domain_actions action LEFT JOIN finnor_os.business_effects effect ON effect.id=action.business_effect_id
                WHERE action.tenant_id=$1 AND action.work_id=$2 AND action.action_type=$3 ORDER BY action.created_at`,
              [tenantA, work.workId, actionType],
            );
            const steps = await admin.query(`SELECT step_number, phase, iteration_outcome, decision, decision_reason, observation, failure FROM finnor_os.work_objective_steps
              WHERE tenant_id=$1 AND objective_loop_id=$2 ORDER BY step_number`, [tenantA, objective.objectiveLoopId]);
            observations.push({ outcome, actions: actions.rows, steps: steps.rows });
            if (output) await writeFile(resolve(output, `planner-${actionType}.json`), JSON.stringify(observations, null, 2), { mode: 0o600 });
            expect(actions.rows.length).toBeLessThanOrEqual(1);
            const action = actions.rows[0];
            if (action) return action;
            expect(outcome).toBe("continue");
          }
          throw new Error(`Objective did not produce ${actionType}`);
        };
        const approvePlannedAction = async (action: Awaited<ReturnType<typeof planAction>>) => {
          if (action.status !== "pending") return;
          expect(action.effect_hash).toBeTruthy();
          const approved = await http.request(`actions/${action.id}/confirm`, {
            expectedEffectHash: action.effect_hash, typedConfirmation: true,
          });
          expect(approved.status, JSON.stringify(approved.body)).toBe(200);
        };
        const executePlannedAction = async (actionType: string, action: Awaited<ReturnType<typeof planAction>>) => {
          await approvePlannedAction(action);
          const execution = await driveDurableAction(tenantA, action.id);
          const state = await admin.query(`SELECT action.status, effect.status AS effect_status, effect.verification
            FROM finnor_os.domain_actions action LEFT JOIN finnor_os.business_effects effect ON effect.id=action.business_effect_id
            WHERE action.tenant_id=$1 AND action.id=$2`, [tenantA, action.id]);
          if (output) await writeFile(resolve(output, `planner-executed-${actionType}.json`), JSON.stringify({ execution, state: state.rows }, null, 2), { mode: 0o600 });
          expect(execution, JSON.stringify(execution)).toMatchObject({ status: "success", output: { verified: true } });
          return execution;
        };
        let comparisonActionId: string;
        let exported;
        if (plannerMemo) {
          const primary = await planAction("select_ic_underwriting_run");
          expect(primary.payload.underwritingRunId).toBe(result.id);
          await executePlannedAction("select_ic_underwriting_run", primary);
          readCase = await http.read(casePath);
          expect(readCase.body.case.primaryUnderwritingRunId).toBe(result.id);
          comparisonInput.expectedCaseVersion = readCase.body.case.version;
          const comparison = await planAction("create_ic_memo_draft");
          expect(comparison.payload.alternativeRunIds).toEqual(expect.arrayContaining(comparisonInput.alternativeRunIds));
          expect(comparison.payload.alternativeRunIds).toHaveLength(comparisonInput.alternativeRunIds.length);
          comparisonActionId = comparison.id;
          exported = await executePlannedAction("create_ic_memo_draft", comparison);
        } else {
          const comparison = await orchestrator.draftKnownAction("create_ic_memo_draft", comparisonInput, tenantA, actionContext);
          if (output) await writeFile(resolve(output, "comparison-draft.json"), JSON.stringify(comparison, null, 2), { mode: 0o600 });
          expect(comparison.result).toMatchObject({ status: "success", output: { queued: true } });
          comparisonActionId = comparison.action.id;
          exported = await driveDurableAction(tenantA, comparisonActionId);
        }
        expect(exported, JSON.stringify(exported)).toMatchObject({ status: "success", output: { verified: true } });
        const comparisonState = exported.output.canonicalState as Record<string, unknown>;
        const comparisonVersion = idOf(comparisonState, "documentVersionId");
        const comparisonDocument = idOf(comparisonState, "documentId");
        const comparisonResponse = await http.readResponse(`documents/${comparisonDocument}`, { versionId: comparisonVersion });
        expect(comparisonResponse.status).toBe(200);
        const comparisonBytes = Buffer.from(await comparisonResponse.arrayBuffer());
        const comparisonXml = new OfficePackage(comparisonBytes).text("word/document.xml");
        expect(comparisonXml).toContain("Underwriting alternatives for disputed EBITDA");
        expect(comparisonXml).toContain("USD 160,000,000");
        expect(comparisonXml).toContain("USD 144,000,000");
        expect(comparisonXml).toContain("USD 16,000,000");
        for (const run of alternatives) expect(comparisonXml).toContain(`underwriting_run:${run.id}`);
        if (plannerMemo) {
          const selection = await planAction("select_ic_memo_version");
          expect(selection.payload).toMatchObject({ documentId: comparisonDocument, documentVersionId: comparisonVersion, sourceCompleteness: "CONFLICTING" });
          await executePlannedAction("select_ic_memo_version", selection);
        } else {
          readCase = await http.read(casePath);
          expect(readCase.status, JSON.stringify(readCase.body)).toBe(200);
          const selection = await http.request(`${casePath}/memos`, {
            ...selectionInput, expectedCaseVersion: readCase.body.case.version, documentId: comparisonDocument,
            expectedPacketRevision: readCase.body.packetRevision.id,
            documentVersionId: comparisonVersion, sourceCompleteness: "CONFLICTING", idempotencyKey: randomUUID(),
          });
          expect(selection.status, JSON.stringify(selection.body)).toBe(201);
        }
        readCase = await http.read(casePath);
        expect(readCase.status).toBe(200);
        expect(readCase.body).toMatchObject({
          case: { state: "PREPARING", primaryUnderwritingRunId: result.id, finalDecisionId: null },
          memo: { documentVersionId: comparisonVersion, sourceCompleteness: "CONFLICTING" },
        });
        const wrongBasis = await orchestrator.draftKnownAction("create_ic_memo_draft", {
          ...comparisonInput, expectedCaseVersion: readCase.body.case.version, alternativeRunIds: [managementRun.id, String(result.id)],
        }, tenantA, actionContext);
        expect(wrongBasis.result).toMatchObject({
          status: "failure", output: { groundingBlocked: true, code: "IC_MEMO_ALTERNATIVES_CONFLICT" },
        });
        if (output) {
          const settled = await admin.query(
            "SELECT status, effect, verification FROM finnor_os.business_effects WHERE tenant_id=$1 AND domain_action_id=$2",
            [tenantA, comparisonActionId],
          );
          await writeFile(resolve(output, "committee-alternatives.docx"), comparisonBytes, { mode: 0o600 });
          await writeFile(resolve(output, "comparison-owner.json"), JSON.stringify({
            selected: readCase.body, effect: settled.rows[0], rejected: wrongBasis.result,
          }, null, 2), { mode: 0o600 });
        }
        const memoPath = `documents/${comparisonDocument}`;
        const versionQuery = { versionId: comparisonVersion };
        const selectionId = readCase.body.memo.id;
        const preChangeAsOf = readCase.body.asOf;
        const observePinnedMemo = async (identity: "actor" | "other" = "actor") => {
          const download = await http.readResponse(memoPath, versionQuery, identity);
          const currentDownload = await http.readResponse(memoPath, {}, identity);
          const artifact = await http.readResponse(`${memoPath}/artifact`, versionQuery, identity);
          const semantic = await http.readResponse(`${memoPath}/artifact/ir/${comparisonVersion}`, { limit: "500" }, identity);
          const committee = await http.read(casePath, identity);
          const historical = await http.readResponse(casePath, { asOf: preChangeAsOf }, identity);
          const historicalBody = await historical.json();
          const downloaded = Buffer.from(await download.arrayBuffer());
          return {
            statuses: [download.status, currentDownload.status, artifact.status, semantic.status],
            byteSha256: download.ok ? createHash("sha256").update(downloaded).digest("hex") : null,
            renderedAlternatives: /160,000,000|144,000,000/.test(await semantic.text()),
            committeeStatus: committee.status,
            pinnedArtifact: committee.body.artifacts?.memo?.documentVersionId ?? null,
            selectionId: committee.body.case?.currentMemoId ?? null,
            historicalPinnedArtifact: historicalBody.artifacts?.memo?.documentVersionId ?? null,
          };
        };
        const accessibleMemo = await observePinnedMemo();
        const peerBeforeRevocation = await observePinnedMemo("other");
        const peerAssignments = await admin.query(`UPDATE finnor_os.employee_role_assignments SET active=false
          WHERE tenant_id=$1 AND employee_id=$2 AND active RETURNING role_id`, [tenantA, peer]);
        expect(peerAssignments.rows.length).toBeGreaterThan(0);
        const peerMemo = await observePinnedMemo("other");
        const workspacePath = `investment-cases/${investmentCaseA}/underwriting`;
        const visibleWorkspace = await http.read(workspacePath);
        expect(visibleWorkspace.status).toBe(200);
        expect(visibleWorkspace.body.scenarios).toEqual(expect.arrayContaining(alternatives.map(run => expect.objectContaining({ id: run.scenarioId }))));
        const visibleWork = await http.read(`works/${work.workId}`);
        expect(visibleWork.status).toBe(200);
        expect(JSON.stringify(visibleWork.body)).not.toMatch(/18000000|20000000|144000000|160000000/);
        const excluded = await orchestrator.draftKnownAction("create_underwriting_run", {
          ...scenarioPayload, committeeEbitda: { icCaseId, documentVersionId: sources[2]!.versionId, periodEnd: "2025-12-31" },
        }, tenantA, actionContext);
        expect(excluded.result).toMatchObject({ status: "failure", output: { groundingBlocked: true, code: "IC_SCENARIO_SOURCE_CONFLICT" } });
        const incompatible = await orchestrator.draftKnownAction("create_underwriting_run", {
          ...scenarioPayload, modelVersionId, baseRunId: baseRun.id,
          committeeEbitda: { icCaseId, documentVersionId: sources[0]!.versionId, periodEnd: "2025-12-31" },
        }, tenantA, actionContext);
        expect(incompatible.result).toMatchObject({ status: "failure", output: { groundingBlocked: true, code: "IC_SCENARIO_MODEL_CONFLICT" } });
        const deniedGrant = randomUUID();
        await admin.query(`INSERT INTO finnor_os.role_authority_grants
          (id,tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required)
          VALUES($1,$2,$3,'query:pe_world_state','document','deny','high',false)`,
          [deniedGrant, tenantA, roleId]);
        const revoked = await http.read(`underwriting/runs/${managementRun.id}`);
        const revokedWorkspace = await http.read(workspacePath);
        const revokedMemo = await observePinnedMemo();
        const revokedDraft = await http.request(`${memoPath}/artifact/drafts`, { baseVersionId: comparisonVersion });
        await admin.query("DELETE FROM finnor_os.role_authority_grants WHERE tenant_id=$1 AND id=$2", [tenantA, deniedGrant]);
        const restoredMemo = await observePinnedMemo();
        expect(revoked.status, JSON.stringify(revoked.body)).toBe(404);
        expect(JSON.stringify(revoked.body)).not.toContain("160000000");
        expect(revokedWorkspace.status).toBe(200);
        expect(revokedWorkspace.body.scenarios.some((scenario: { id: string }) => alternatives.some(run => run.scenarioId === scenario.id))).toBe(false);
        const queued = await orchestrator.draftKnownAction("create_underwriting_run", {
          ...scenarioPayload, committeeEbitda: { icCaseId, documentVersionId: sources[1]!.versionId, periodEnd: "2025-12-31" },
        }, tenantA, actionContext);
        expect(queued.result).toMatchObject({ status: "success", output: { queued: true } });
        const staleComparison = await orchestrator.draftKnownAction("create_ic_memo_draft", {
          ...comparisonInput, expectedCaseVersion: readCase.body.case.version, title: "Stale Committee EBITDA alternatives",
        }, tenantA, actionContext);
        expect(staleComparison.result).toMatchObject({ status: "success", output: { queued: true } });
        const archiveSource = async () => {
          await admin.query("UPDATE finnor_os.documents SET archived_at=now() WHERE tenant_id=$1 AND id=$2",
            [tenantA, sources[1]!.documentId]);
        };
        if (output && process.env.FINNOR_IC_MEMO_MOUNTED === "1") {
          const thread = await http.request("threads", { title: "Committee EBITDA alternatives", workId: work.workId });
          expect(thread.status, JSON.stringify(thread.body)).toBe(201);
          const { verifyMountedCommitteeMemo } = await import("../../scripts/transformation/mounted-financial-explanation");
          await verifyMountedCommitteeMemo({
            output, authOrigin: http.authOrigin, apiOrigin: http.origin, email: http.loginEmail,
            threadId: idOf(thread.body.thread), dealId: dealA, caseId: icCaseId,
            documentId: comparisonDocument, versionId: comparisonVersion,
            byteSha256: createHash("sha256").update(comparisonBytes).digest("hex"), archiveSource,
          });
        } else await archiveSource();
        const archivedMemo = await observePinnedMemo();
        if (output) await writeFile(resolve(output, "selected-memo-authority.json"), JSON.stringify({
          documentId: comparisonDocument, documentVersionId: comparisonVersion,
          accessible: accessibleMemo, peerBeforeRevocation, peer: peerMemo, peerRevokedAssignments: peerAssignments.rows,
          revoked: revokedMemo, revokedDraft, restored: restoredMemo, archived: archivedMemo,
        }, null, 2), { mode: 0o600 });
        expect(accessibleMemo).toMatchObject({
          statuses: [200, 200, 200, 200], byteSha256: createHash("sha256").update(comparisonBytes).digest("hex"),
          renderedAlternatives: true, committeeStatus: 200, selectionId,
          pinnedArtifact: comparisonVersion, historicalPinnedArtifact: comparisonVersion,
        });
        expect(peerBeforeRevocation).toEqual(accessibleMemo);
        expect(restoredMemo).toEqual(accessibleMemo);
        expect(revokedDraft.status).toBe(404);
        for (const unavailable of [peerMemo, revokedMemo, archivedMemo]) {
          expect(unavailable).toEqual({
            statuses: [404, 404, 404, 404], byteSha256: null,
            renderedAlternatives: false, committeeStatus: 200, selectionId,
            pinnedArtifact: null, historicalPinnedArtifact: null,
          });
        }
        const archivedDuringQueue = await driveDurableAction(tenantA, queued.action.id);
        expect(archivedDuringQueue).toMatchObject({ status: "failure" });
        expect(archivedDuringQueue.error).toContain("Select one admitted positive EBITDA assertion");
        const rejectedComparison = await driveDurableAction(tenantA, staleComparison.action.id);
        expect(rejectedComparison).toMatchObject({ status: "failure" });
        expect(rejectedComparison.error).toMatch(/committee|alternative/i);
        const staleDraft = await admin.query("SELECT id FROM finnor_os.documents WHERE tenant_id=$1 AND id=$2",
          [tenantA, staleComparison.action.id]);
        expect(staleDraft.rows).toEqual([]);
        if (output) await writeFile(resolve(output, "stale-comparison.json"), JSON.stringify({
          result: rejectedComparison, createdDocuments: staleDraft.rows,
        }, null, 2), { mode: 0o600 });
        const stale = await http.request("underwriting/runs", {
          investmentCaseId: investmentCaseA, modelVersionId: scenarioModelVersionId, baseRunId: scenarioBase.id,
          scenarioId: qoeRun.scenarioId, worldAt: valuationWorldAt, idempotencyKey: randomUUID(), workId: work.workId,
        });
        expect(stale.status, JSON.stringify(stale.body)).toBe(409);
        const archived = await http.read(`underwriting/runs/${qoeRun.id}`);
        expect(archived.status, JSON.stringify(archived.body)).toBe(404);
        expect(JSON.stringify(archived.body)).not.toContain("144000000");
        const rows = await admin.query("SELECT id FROM finnor_os.underwriting_runs WHERE tenant_id=$1 AND model_version_id=$2", [tenantA, scenarioModelVersionId]);
        expect(rows.rowCount).toBe(3);
        if (output) await writeFile(resolve(output, "committee-alternatives.json"), JSON.stringify({
          alternatives, base: scenarioBase, excluded: excluded.result, incompatible: incompatible.result,
          revoked, revokedWorkspaceStatus: revokedWorkspace.status, archivedDuringQueue, stale, archived, persistedRunCount: rows.rowCount,
        }, null, 2), { mode: 0o600 });

        const attempted = await orchestrator.draftKnownAction("prepare_ic_recommendation", {
          dealId: dealA, icCaseId, expectedCaseVersion: readCase.body.case.version,
          memoId: readCase.body.memo.id, underwritingRunId: result.id,
        }, tenantA, { workId: work.workId, initiatedBy: ownerA, source: "p4-governed-integration" });
        expect(attempted.result).toMatchObject({
          status: "failure", output: { groundingBlocked: true, code: "IC_MEMO_SOURCE_INCOMPLETE" },
        });
        const effect = await admin.query(
          "SELECT id FROM finnor_os.business_effects WHERE tenant_id=$1 AND domain_action_id=$2",
          [tenantA, attempted.action.id],
        );
        expect(effect.rows).toEqual([]);
        if (output) {
          await writeFile(resolve(output, "recommendation-refusal.json"), JSON.stringify(attempted.result, null, 2), { mode: 0o600 });
        }
      }


    } finally {
      await http.close();
    }
  }, process.env.FINNOR_IC_MEMO_MOUNTED === "1" || plannerMemo ? 210_000 : 45_000);
});
