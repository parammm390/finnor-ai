import { appendVerifiedVersion, checkVersionBytes } from "./verified-version";
import { sql } from "drizzle-orm";
import { evaluateAuthority } from "@finnor/authority";
import { lockTenantMaterialCutTx, withTenant, type Db } from "@finnor/db";
import { loadDocumentVersion, recordBusinessEvent, setDocumentVersionHead, type DocumentVersion } from "@finnor/data-platform";
import {
  MicrosoftDelegatedExcelTransport,
  MicrosoftDriveArtifactTransport,
  MicrosoftGraphClient,
  type MicrosoftGraphMutationAudit,
  type MicrosoftDriveItemMetadata,
} from "@finnor/provider-microsoft365";
import { ProviderAuthError, resolveMicrosoftDelegatedAuthContext } from "@finnor/security";
import { ensure, sha256 } from "@finnor/ooxml";
import {
  claimOwnedExternalOperation,
  markOwnedExternalOperationDivergent,
  readOwnedExternalOperation,
  reconcileOwnedExternalOperationTx,
  recordOwnedExternalOperationResult,
  type ClaimedProviderOperation,
  type ExternalOperationRow,
} from "@finnor/tools";
import type { ArtifactActor } from "./service";
import { interpret, loadArtifactIRSnapshot, saveArtifactIRSnapshot } from "./service";
import { verifyCalculationReadback, storedCalculationRanges } from "./calculation-readback";
import { recordArtifactMetric } from "./telemetry";
import { artifactOperationRequestHash, assertArtifactOperationDispatch, assertArtifactProviderIdentity, microsoftGraphMutationAudit } from "./provider-operation";

export interface RecalculationRange {
  worksheetId: string;
  address: string;
}

interface ExcelTransport {
  createSession(driveId: string, itemId: string, persistChanges?: boolean): Promise<string>;
  readRange(driveId: string, itemId: string, worksheetId: string, address: string, sessionId?: string): Promise<Record<string, unknown>>;
  calculate(driveId: string, itemId: string, sessionId: string, calculationType?: "Recalculate" | "Full" | "FullRebuild"): Promise<void>;
  closeSession(driveId: string, itemId: string, sessionId: string): Promise<void>;
}

interface FileTransport {
  metadata(identity: { driveId: string; itemId: string }): Promise<MicrosoftDriveItemMetadata>;
  download(identity: { driveId: string; itemId: string }): Promise<{ metadata: MicrosoftDriveItemMetadata; bytes: Buffer }>;
}

export interface ArtifactRecalculationDependencies {
  transports(actor: ArtifactActor, mutationAudit?: MicrosoftGraphMutationAudit): Promise<{ excel: ExcelTransport; file: FileTransport }>;
}

export const defaultArtifactRecalculationDependencies: ArtifactRecalculationDependencies = {
  async transports(actor, mutationAudit) {
    const auth = await resolveMicrosoftDelegatedAuthContext({ tenantId: actor.tenantId, principalId: actor.employeeId ?? actor.userId });
    const client = new MicrosoftGraphClient(auth, { ...(mutationAudit ? { mutationAudit } : {}) });
    return {
      excel: new MicrosoftDelegatedExcelTransport(client),
      file: new MicrosoftDriveArtifactTransport(client, "delegated"),
    };
  },
};

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

async function loadBinding(db: Db, actor: ArtifactActor, documentId: string, versionId: string, requireCurrentProviderHead: boolean) {
  const result = await db.execute(sql`
    SELECT r.id::text external_ref_id,r.integration_id::text,r.external_id,r.observed_state,
           h.version_id::text provider_head_version_id
    FROM finnor_os.external_refs r
    JOIN finnor_os.document_version_heads h
      ON h.tenant_id=r.tenant_id AND h.document_id=r.internal_id AND h.kind='provider' AND h.head_key=r.id::text
    WHERE r.tenant_id=${actor.tenantId}::uuid AND r.internal_id=${documentId}::uuid AND r.entity='document'
      AND r.provider='microsoft_graph' AND r.external_object_type='microsoft_drive_item'
      AND r.mapping_status='mapped' AND NOT r.provider_deleted
    ORDER BY r.updated_at DESC LIMIT 1
  `);
  const row = result.rows[0];
  ensure(row, "MICROSOFT_DOCUMENT_BINDING_NOT_FOUND");
  if (requireCurrentProviderHead) ensure(row.provider_head_version_id === versionId, "STALE_PROVIDER_BASE_VERSION");
  const payload = object(row.observed_state);
  ensure(typeof payload.driveId === "string" && typeof payload.id === "string", "MICROSOFT_FILE_IDENTITY_MISSING");
  return {
    externalRefId: String(row.external_ref_id),
    integrationId: String(row.integration_id),
    externalId: String(row.external_id),
    driveId: payload.driveId,
    itemId: payload.id,
    providerHeadVersionId: String(row.provider_head_version_id),
  };
}

const recalculationOperationKey = (versionId: string): string => `artifact-recalculate:${versionId}:full-rebuild`;

function recalculationRequestHash(input: {
  documentId: string;
  versionId: string;
  integrationId: string;
  driveId: string;
  itemId: string;
}): string {
  return artifactOperationRequestHash({ ...input, calculationType: "FullRebuild" });
}

function validRange(range: RecalculationRange): boolean {
  return range.worksheetId.length > 0 && range.worksheetId.length <= 512
    && range.address.length > 0 && range.address.length <= 512
    && !/[\u0000-\u001f]/.test(range.worksheetId + range.address);
}

const terminal = (state:string) => state==="verified" || state==="reconciled";

// A completed source operation owns one immutable historical child. Resolve that
// record from the canonical event and receipt; a later remote save is a different
// observation and cannot move either head on behalf of the old operation.
async function originalCalculation(db:Db, actor:ArtifactActor,
  input:{documentId:string;versionId:string;ranges:RecalculationRange[]}, key:string, operationId:string) {
  const witness=await db.execute(sql`SELECT ev.payload->>'documentVersionId' AS child, op.response AS receipt
    FROM finnor_os.external_operations op JOIN finnor_os.business_events ev ON ev.tenant_id=op.tenant_id
    WHERE op.tenant_id=${actor.tenantId}::uuid AND op.id=${operationId}::uuid
      AND op.owner_type='artifact_operation' AND op.owner_key=${input.documentId} AND op.operation_key=${key}
      AND op.status='succeeded' AND op.verification_status='verified' AND op.execution_state IN ('verified','reconciled')
      AND ev.entity_type='document' AND ev.entity_id=${input.documentId}::uuid AND ev.event_type='artifact_excel_recalculated'
      AND ev.payload->>'operationKey'=${key} AND ev.payload->>'sourceVersionId'=${input.versionId}
      AND ev.payload->>'artifactOperationId'=${operationId} LIMIT 2`);
  const row=witness.rows[0], receipt=object(row?.receipt);
  if(witness.rows.length!==1 || typeof row?.child!=="string" || row.child!==receipt.documentVersionId || receipt.sourceVersionId!==input.versionId
    || receipt.verification!=="all_formula_cache_values_observed" || receipt.providerAcknowledged!==true || receipt.calculationType!=="FullRebuild")return null;
  const saved=await loadDocumentVersion(db,actor.tenantId,input.documentId,row.child);
  const snapshot=await loadArtifactIRSnapshot(db,actor.tenantId,row.child);
  if(!saved || saved.version.parent_version_id!==input.versionId || saved.version.origin!=="readback" || saved.version.provider_etag!==receipt.eTag
    || saved.version.byte_sha256!==receipt.readbackByteSha256 || sha256(saved.bytes)!==saved.version.byte_sha256
    || snapshot?.calculationStatus!=="verified" || snapshot.ir.semanticHash!==receipt.readbackSemanticHash)return null;
  const outputs=storedCalculationRanges(snapshot.ir,input.ranges);
  return {status:"verified" as const,versionId:saved.version.id,outputSource:"stored_readback" as const,
    outputStatus:outputs?"available" as const:"unavailable" as const,outputs:outputs??[],
    ...(outputs?{}:{reason:"EXCEL_HISTORICAL_RANGE_MAPPING_UNAVAILABLE"})};
}

async function recalculateArtifactWorkbookInternal(
  actor: ArtifactActor,
  input: { documentId: string; versionId: string; ranges: RecalculationRange[] },
  dependencies: ArtifactRecalculationDependencies = defaultArtifactRecalculationDependencies,
) {
  ensure(input.ranges.length > 0 && input.ranges.length <= 100 && input.ranges.every(validRange), "INVALID_RECALCULATION_RANGES");
  const owner = { type: "artifact_operation" as const, key: input.documentId };
  const operationKey = recalculationOperationKey(input.versionId);
  let providerOperation: ExternalOperationRow | null = await readOwnedExternalOperation(actor.tenantId, owner, operationKey);
  const prepared = await withTenant(actor.tenantId, async (db) => {
    const loaded = await loadDocumentVersion(db, actor.tenantId, input.documentId, input.versionId);
    ensure(loaded && (loaded.version.format === "xlsx" || loaded.version.format === "xlsm"), "RECALCULATION_REQUIRES_WORKBOOK");
    checkVersionBytes(loaded.version, loaded.bytes);
    const snapshot = await loadArtifactIRSnapshot(db, actor.tenantId, input.versionId);
    const ir = snapshot?.ir ?? await interpret(loaded.bytes);
    const binding = await loadBinding(db, actor, input.documentId, input.versionId, providerOperation === null);
    return { loaded, ir, binding };
  });
  const providerRequestHash = recalculationRequestHash({
    documentId: input.documentId,
    versionId: input.versionId,
    integrationId: prepared.binding.integrationId,
    driveId: prepared.binding.driveId,
    itemId: prepared.binding.itemId,
  });
  if (providerOperation && providerOperation.requestHash !== providerRequestHash) {
    throw new Error("Artifact recalculation logical operation conflicts with immutable provider intent");
  }

  const decision = await evaluateAuthority(actor, {
    operation: "execution",
    capability: "artifact:recalculate",
    resource: { type: "document", id: input.documentId },
    risk: "medium",
  });
  ensure(decision.outcome === "allowed", decision.outcome === "approval_required" ? "ARTIFACT_RECALCULATION_APPROVAL_REQUIRED" : "ARTIFACT_RECALCULATION_DENIED");

  const missingTerminal = () => ({status:"stale" as const,versionId:input.versionId,reason:"EXCEL_TERMINAL_WITNESS_UNAVAILABLE",outputs:[]});
  if(providerOperation && terminal(providerOperation.executionState)){
    const opId=providerOperation.id;
    return (await withTenant(actor.tenantId,db=>originalCalculation(db,actor,input,operationKey,opId))) ?? missingTerminal();
  }

  let transports: { excel: ExcelTransport; file: FileTransport };
  try {
    transports = await dependencies.transports(actor);
  } catch (error) {
    if (error instanceof ProviderAuthError) {
      return { status: "stale" as const, versionId: input.versionId, reason: "DELEGATED_EXCEL_UNAVAILABLE", outputs: [] };
    }
    throw error;
  }

  // Metadata is read-only and may precede the effect claim. It prevents a new
  // operation from starting against a provider head that already diverged.
  if (!providerOperation) {
    const providerHead = await transports.file.metadata(prepared.binding);
    assertArtifactProviderIdentity(providerHead, prepared.binding);
    ensure(providerHead.eTag === prepared.loaded.version.provider_etag, "PROVIDER_BASE_ETAG_MISMATCH");
  }

  const claim = await claimOwnedExternalOperation(
    actor.tenantId,
    owner,
    operationKey,
    providerRequestHash,
    "microsoft_graph",
    undefined,
    undefined,
    {
      protocolVersion: 2,
      targetKey: `${prepared.binding.driveId}/${prepared.binding.itemId}`,
      integrationId: prepared.binding.integrationId,
      retrySafety: "readback_required",
      verification: "readback",
      idempotency: {
        mode: "readback",
        scope: `tenant-integration:${prepared.binding.integrationId}:excel-workbook`,
      },
    },
  );
  let providerClaim: ClaimedProviderOperation | null = claim.claimed ? claim : null;
  providerOperation = claim.claimed ? claim.operation : claim.existing;
  if (providerOperation.requestHash !== providerRequestHash) {
    throw new Error("Artifact recalculation logical operation conflicts with immutable provider intent");
  }

  let mutationAudit: ReturnType<typeof microsoftGraphMutationAudit> | null = null;
  let providerMutationEntered = false;
  let sessionId: string | null = null;
  let closeAttempted = false;
  const assertDispatch = async (claim: ClaimedProviderOperation, invocationId?: string) => {
    await assertArtifactOperationDispatch({
      actor, documentId: input.documentId, capability: "artifact:recalculate", claim,
      requestHash: providerRequestHash, invocationId,
      validateOwner: async db => {
        const current = await loadBinding(db, actor, input.documentId, input.versionId, true);
        ensure(artifactOperationRequestHash(current) === artifactOperationRequestHash(prepared.binding),
          "ARTIFACT_RECALCULATION_BINDING_CHANGED");
      },
    });
  };
  const outputs: Array<{ worksheetId: string; address: string; value: Record<string, unknown> }> = [];
  let outputBytes = 0;
  const collectRanges = async (activeSessionId?: string) => {
    for (const range of input.ranges) {
      const value = await transports.excel.readRange(
        prepared.binding.driveId,
        prepared.binding.itemId,
        range.worksheetId,
        range.address,
        activeSessionId,
      );
      const rangeBytes = Buffer.byteLength(JSON.stringify(value));
      ensure(rangeBytes <= 1_048_576, "EXCEL_RANGE_RESPONSE_TOO_LARGE");
      outputBytes += rangeBytes;
      ensure(outputBytes <= 4_194_304, "EXCEL_OUTPUT_RESPONSE_TOO_LARGE");
      outputs.push({ ...range, value });
    }
  };

  try {
    if (providerClaim) {
      const activeClaim = providerClaim;
      mutationAudit = microsoftGraphMutationAudit({
        tenantId: actor.tenantId, claim: activeClaim, logicalRequestHash: providerRequestHash,
        beforeConsequentialDispatch: invocationId => assertDispatch(activeClaim, invocationId),
      });
      // Credential/transport failure is inside the durable attempt's failure
      // handler, so it cannot strand a claimed operation before any dispatch.
      transports = await dependencies.transports(actor, mutationAudit);
      const providerHead = await transports.file.metadata(prepared.binding);
      assertArtifactProviderIdentity(providerHead, prepared.binding);
      ensure(providerHead.eTag === prepared.loaded.version.provider_etag, "PROVIDER_BASE_ETAG_MISMATCH");
      await assertDispatch(activeClaim);
      providerMutationEntered = true;
      sessionId = await transports.excel.createSession(prepared.binding.driveId, prepared.binding.itemId, true);
      await assertDispatch(activeClaim);
      await transports.excel.calculate(prepared.binding.driveId, prepared.binding.itemId, sessionId, "FullRebuild");
      await collectRanges(sessionId);
      await assertDispatch(activeClaim);
      closeAttempted = true;
      await transports.excel.closeSession(prepared.binding.driveId, prepared.binding.itemId, sessionId);
      sessionId = null;
      providerOperation = await recordOwnedExternalOperationResult(
        actor.tenantId,
        providerOperation.id,
        "succeeded",
        { calculationType: "FullRebuild", providerAcknowledged: true },
        providerClaim.providerOperationAttemptId,
      );
      if (!providerOperation) throw new Error("Artifact recalculation provider acknowledgement was not persisted");
    } else {
      // Duplicate delivery performs observation only. Range GETs do not create a
      // workbook session and therefore cannot repeat the consequential calculation.
      await collectRanges();
    }
  } catch (error) {
    if (providerClaim && providerOperation && mutationAudit?.preparedInvocationCount() === 0) {
      await recordOwnedExternalOperationResult(
        actor.tenantId,
        providerOperation.id,
        providerMutationEntered ? "unknown" : "failed",
        {
          failure: error instanceof Error ? error.message : "ARTIFACT_RECALCULATION_FAILED",
          definitePreDispatch: !providerMutationEntered,
        },
        providerClaim.providerOperationAttemptId,
      ).catch(() => undefined);
    }
    throw error;
  } finally {
    if (sessionId && providerClaim && !closeAttempted) {
      // Cleanup is still a physical mutation. Do not amplify revoked authority
      // or blindly retry a close whose delivery is already uncertain.
      await assertDispatch(providerClaim)
        .then(() => transports.excel.closeSession(prepared.binding.driveId, prepared.binding.itemId, sessionId!))
        .catch(() => undefined);
    }
  }

  const readback = await transports.file.download(prepared.binding);
  assertArtifactProviderIdentity(readback.metadata, prepared.binding);
  const readbackIR = await interpret(readback.bytes, { fileName: readback.metadata.name });
  const saved = verifyCalculationReadback(prepared.ir, readbackIR, outputs, { source: prepared.loaded.bytes, saved: readback.bytes });
  if (saved.status === "divergent") {
    await markOwnedExternalOperationDivergent(actor.tenantId, providerOperation.id, {
      verification: "divergent", driveItemId: readback.metadata.id,
      eTag: readback.metadata.eTag, readbackSemanticHash: readbackIR.semanticHash,
    }, providerClaim?.providerOperationAttemptId, providerOperation.version);
    ensure(false, saved.reason);
  }
  if (saved.status === "stale") return { status: "stale" as const, versionId: input.versionId, reason: saved.reason, outputs: [] };
  // Range GETs are observation only: they cannot prove that an ambiguous prior
  // FullRebuild was dispatched and acknowledged. Nor can observing some formula
  // cells turn unobserved caches into globally verified financial inputs.
  const receipt = object(providerOperation.response);
  if (providerOperation.status !== "succeeded" || receipt.providerAcknowledged !== true || receipt.calculationType !== "FullRebuild")
    return { status: "stale" as const, versionId: input.versionId, reason: "EXCEL_FULL_REBUILD_ACKNOWLEDGEMENT_MISSING", outputs: [] };
  if (saved.status === "ranges_only") return {
    status: "ranges_verified" as const, sourceVersionId: input.versionId, readbackSemanticHash: readbackIR.semanticHash,
    coveredFormulas: saved.coveredFormulas, formulaCount: saved.formulaCount, outputs,
  };
  const operationId=providerOperation.id;
  const readbackByteSha256=sha256(readback.bytes);
  return withTenant(actor.tenantId, async (db) => {
    // Same owner lock/order as document-version writers; reconciliation, both heads,
    // verified snapshot and event commit together or not at all.
    await lockTenantMaterialCutTx(db,actor.tenantId);
    const op=await db.execute(sql`SELECT execution_state FROM finnor_os.external_operations
        WHERE tenant_id=${actor.tenantId}::uuid AND id=${operationId}::uuid FOR UPDATE`);
    if(terminal(String(op.rows[0]?.execution_state)))
      return (await originalCalculation(db,actor,input,operationKey,operationId)) ?? missingTerminal();
    const current=await db.execute(sql`SELECT version_id FROM finnor_os.document_version_heads
      WHERE tenant_id=${actor.tenantId}::uuid AND document_id=${input.documentId}::uuid AND kind='current' AND head_key='default'`);
    const expectedCurrent=(current.rows[0]?.version_id as string|undefined)??null;
    if(expectedCurrent!==null && expectedCurrent!==input.versionId)
      return {status:"stale" as const,versionId:input.versionId,reason:"EXCEL_CURRENT_HEAD_MOVED",outputs:[]};
    const version = await appendVerifiedVersion(db, {
      tenantId: actor.tenantId,
      documentId: input.documentId,
      bytes: readback.bytes,
      mediaType: readback.metadata.mimeType ?? prepared.loaded.version.media_type,
      format: readbackIR.kind as DocumentVersion["format"],
      origin: "readback",
      actor: actor.userId,
      parentVersionId: input.versionId,
      sourceSystem: "microsoft_graph_excel",
      sourceRef: prepared.binding.externalId,
      providerVersionId: readback.metadata.providerVersionId ?? undefined,
      providerEtag: readback.metadata.eTag,
      providerCtag: readback.metadata.cTag ?? undefined,
      head: { kind: "provider", key: prepared.binding.externalRefId, expectedVersionId: input.versionId },
    });
    await saveArtifactIRSnapshot(db, actor.tenantId, version.id, readbackIR, "verified");
    await setDocumentVersionHead(db, { tenantId: actor.tenantId, documentId: input.documentId, kind: "current", key: "default", versionId: version.id, expectedVersionId: expectedCurrent });
    await reconcileOwnedExternalOperationTx(db,actor.tenantId,operationId,"succeeded",{
      verification:"all_formula_cache_values_observed",calculationType:"FullRebuild",providerAcknowledged:true,
      coveredFormulas:saved.coveredFormulas,sourceVersionId:input.versionId,documentVersionId:version.id,
      driveItemId:readback.metadata.id,eTag:readback.metadata.eTag,readbackSemanticHash:readbackIR.semanticHash,readbackByteSha256,
    });
    await recordBusinessEvent(db, {
      tenantId: actor.tenantId,
      entityType: "document",
      entityId: input.documentId,
      eventType: "artifact_excel_recalculated",
      payload: { operationKey, artifactOperationId:operationId, documentVersionId: version.id, sourceVersionId: input.versionId, calculationStatus: "verified", ranges: input.ranges, authorityDecisionId: decision.id },
      source: "microsoft_graph_excel",
    });
    return {status:"verified" as const,versionId:version.id,outputSource:"provider_readback" as const,outputs};
  });
}

export async function recalculateArtifactWorkbook(
  actor: ArtifactActor,
  input: { documentId: string; versionId: string; ranges: RecalculationRange[] },
  dependencies: ArtifactRecalculationDependencies = defaultArtifactRecalculationDependencies,
) {
  const started = Date.now();
  const context = { tenantId: actor.tenantId, traceId: actor.correlationId, documentId: input.documentId, versionId: input.versionId, format: "xlsx" };
  try {
    const result = await recalculateArtifactWorkbookInternal(actor, input, dependencies);
    recordArtifactMetric(context, "artifact_excel_recalc_latency", Date.now() - started, "milliseconds");
    if (result.status === "stale") {
      recordArtifactMetric(context, "artifact_excel_recalc_failures", 1, "count");
      recordArtifactMetric(context, "artifact_stale_calculation_count", 1, "count");
    }
    return result;
  } catch (error) {
    recordArtifactMetric(context, "artifact_excel_recalc_latency", Date.now() - started, "milliseconds");
    recordArtifactMetric(context, "artifact_excel_recalc_failures", 1, "count");
    recordArtifactMetric(context, "artifact_stale_calculation_count", 1, "count");
    throw error;
  }
}
