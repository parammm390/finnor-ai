import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import type { PoolClient } from "pg";
import { reconcileWorkStatus, withReadSavepoint, withTenantTransaction, workAggregate } from "@finnor/db";
import { readCompanyBrainCanvasCut } from "@finnor/private-equity/src/company-brain";
import { authorizeBeliefResources, authorizeBeliefSourceScopes } from "@finnor/private-equity/src/enterprise-beliefs";
import { readIcCanvasEvidenceTx } from "@finnor/private-equity/src/ic-canvas-evidence";
import { getIcWorkspace } from "@finnor/private-equity/src/ic-repository";
import { withPeReadClient } from "@finnor/private-equity/src/repository";
import type { PeMutationContext, PeWorldRootRef } from "@finnor/private-equity/src/types";
import { CanvasCutManifestSchema, type CanvasCutManifest, type CanvasOwner } from "../../../packages/shared-types/src/canvas-cut";
import { verifiedWorkDeck, verifiedWorkIcCase } from "../../../packages/shared-types/src/work-committee-links";
import { requireVisibleWork } from "./work-access";
import { authorizeWorkAnswer, readWorkDocumentReview, readWorkOutcomePack } from "./work-presentation";

type Selection = { workId: string | null; root: PeWorldRootRef | null; icCaseId: string | null };
type RunRef = NonNullable<CanvasCutManifest["versions"]["underwriting"]>["runs"][number];
const readTrace = channel("centropy.canvas.cut");
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const string = (value: unknown) => typeof value === "string" ? value : null;
const runRef = (run: Record<string, unknown>): RunRef => ({
  id: String(run.id), modelVersionId: String(run.modelVersionId), inputHash: String(run.inputHash), resultHash: String(run.resultHash),
});

export async function readCanvasCut(ctx: PeMutationContext, selection: Selection, signal: AbortSignal) {
  const { auth } = ctx;
  const tenantId = auth.tenantId;
  const { root, workId } = selection;
  const unavailable = new Set<CanvasOwner>();
  const withheld = (owner: CanvasOwner, error?: unknown) => {
    unavailable.add(owner);
    readTrace.publish({ event: "unavailable", owner, code: error && typeof error === "object" && "code" in error ? error.code : undefined });
    return null;
  };
  if (workId) {
    try {
      await requireVisibleWork(auth, workId);
      await reconcileWorkStatus(tenantId, workId);
    } catch (error) { withheld("work", error); }
  }
  signal.throwIfAborted();
  const snapshot = await withTenantTransaction(tenantId,
    { userId: auth.userId, isolation: "repeatable read", readOnly: true }, async (db, client) => {
      const observed = await client.query<{ checkedAt: string }>(
        `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "checkedAt"`);
      const checkedAt = observed.rows[0]!.checkedAt;
      const work = workId && !unavailable.has("work") ? await withReadSavepoint(client, async () => {
        await requireVisibleWork(auth, workId, db);
        const value = await workAggregate(tenantId, workId, db);
        if (!value) return withheld("work");
        await authorizeWorkAnswer(auth, workId, value, client);
        return { ...value, documentReview: undefined as Awaited<ReturnType<typeof readWorkDocumentReview>>["documentReview"], outcomePack: await readWorkOutcomePack(db, tenantId, workId) };
      }).catch(error => withheld("work", error)) : null;
      const workHead = work && work.read.complete ? work.events.at(-1)?.seq ?? null
        : work ? (await client.query<{ seq: number }>(
          "SELECT seq FROM finnor_os.work_events WHERE work_id=$1 ORDER BY seq DESC LIMIT 1", [work.work.id],
        )).rows[0]?.seq ?? null : null;
      const workReview = work ? await withReadSavepoint(client, () => readWorkDocumentReview(auth, work, signal, false, { db, client }))
        .catch(() => ({ documentReview: { status: "unavailable" as const }, documents: undefined, verifyAccess: undefined })) : null;
      const workRead = { work, workHead, workReview, checkedAt };
      if (!root) return { ...workRead, graph: null, decision: null };
      signal.throwIfAborted();
      const graph = await withReadSavepoint(client, () => withPeReadClient(ctx, client, () =>
        readCompanyBrainCanvasCut(ctx, root, { db, client, work }))).catch(error => withheld("projection", error));
      if (!graph) return { ...workRead, graph, decision: null };

      const dealId = root.entityType === "pe_deal" ? root.entityId : null;
      const workCase = verifiedWorkIcCase(work, dealId) ?? verifiedWorkDeck(work, dealId)?.caseId ?? null;
      const icId = (dealId && selection.icCaseId) || workCase
        || graph.projection.nodes.find(node => node.type === "pe_ic_case")?.ref.id || null;
      const readIc = async () => {
        if (!icId) return null;
        const ic = graph.bundle.ic.find(value => value.case.id === icId)
          ?? await withPeReadClient(ctx, client, () => getIcWorkspace(ctx, { icCaseId: icId, includeCanvasRevision: true }));
        if (dealId && ic.case.dealId !== dealId) return withheld("ic");
        if (!graph.bundle.world.investmentCases.some(value => value.id === ic.case.investmentCaseId
          && value.version === ic.investmentCase.version)) return withheld("ic");
        const graphCase = graph.bundle.world.provenance.find(ref => ref.entityType === "pe_ic_case" && ref.entityId === icId);
        if (!ic.canvasRevision || (graphCase && (graphCase.entityVersion !== ic.canvasRevision.entityVersion
          || graphCase.snapshotHash !== ic.canvasRevision.snapshotHash))) return withheld("ic");
        const pinnedRun = ic.underwriting ? runRef(ic.underwriting.run) : null;
        if (ic.case.primaryUnderwritingRunId && pinnedRun?.id !== ic.case.primaryUnderwritingRunId) return withheld("ic");
        const memoId = string(ic.case.currentMemoId), recommendationId = string(ic.case.currentRecommendationId);
        const evidence = memoId && recommendationId && pinnedRun && ic.artifacts.memo
          ? await readIcCanvasEvidenceTx(client, tenantId, { caseId: icId, memoId, recommendationId, runId: pinnedRun.id })
          : null;
        const verifyAccess = async (currentClient: PoolClient) => {
          const resources = [
            { type: "pe_ic_case", id: icId },
            ...(evidence?.documents.map(ref => ({ type: "document", id: ref.documentId })) ?? []),
            ...(evidence?.evidence.map(ref => ({ type: "evidence_source", id: ref.sourceId })) ?? []),
          ].filter(ref => !graph.resourceKeys.has(`${ref.type}:${ref.id}`));
          const sources = evidence?.evidence.map(ref => ref.sourceId).filter(id => !graph.sourceIds.has(id)) ?? [];
          // The graph has already authorized its shared dependencies in this permission snapshot.
          if (sources.length) await authorizeBeliefSourceScopes(ctx, root, sources, currentClient);
          if (resources.length) {
            const current = await authorizeBeliefResources(ctx, resources, currentClient);
            if (current.revision !== graph.projection.beliefView?.rights.revision) throw new Error("Committee access changed");
          }
        };
        return { ic, evidence, pinnedRun, verifyAccess };
      };
      const committee = await withReadSavepoint(client, readIc).catch(error => withheld("ic", error));
      const caseId = string(committee?.ic.investmentCase.id)
        ?? graph.projection.nodes.find(node => node.type === "pe_investment_case")?.ref.id ?? null;
      const underwriting = caseId ? graph.bundle.underwriting.find(value => value.investmentCaseId === caseId)?.workspace
        ?? withheld("underwriting") : null;
      const versions = {
        underwriting: underwriting && caseId ? {
          investmentCaseId: caseId,
          investmentCaseVersion: Number((underwriting.investmentCase as Record<string, unknown>).version),
          runs: (underwriting.runs as Array<Record<string, unknown>>).map(runRef),
        } : null,
        committee,
      };
      const graphDocuments = new Map(graph.bundle.world.documents.map(doc => [doc.id, doc]));
      const graphDisagrees = committee?.evidence?.documents.some(ref => {
        const graphDoc = graphDocuments.get(ref.documentId);
        return graphDoc && ((graphDoc.currentVersionId ?? null) !== ref.currentVersionId
          || (graphDoc.currentContentHash ?? null) !== ref.currentContentHash);
      });
      const run = versions.underwriting?.runs.find(item => item.id === committee?.pinnedRun?.id);
      const pinnedRun = committee?.pinnedRun;
      const incompatible = graphDisagrees || (run && pinnedRun && (
        run.modelVersionId !== pinnedRun.modelVersionId || run.inputHash !== pinnedRun.inputHash || run.resultHash !== pinnedRun.resultHash
      )) || (committee && versions.underwriting && versions.underwriting.investmentCaseVersion !== committee.ic.investmentCase.version);
      if (incompatible) {
        withheld("ic");
        readTrace.publish({ event: "incompatible" });
      }
      if (!icId && graph.projection.sourceStatus.some(source => source.owner === "P5 IC" && source.status !== "complete")) {
        withheld("ic");
      }
      return { ...workRead, graph, decision: { workCase, committee: incompatible ? null : committee, underwriting, underwritingVersion: versions.underwriting } };
    });

  // Recheck permissions on fresh authority state before exposing any snapshot.
  // Changes to the business heads themselves can wait for the next read cut.
  signal.throwIfAborted();
  const { work, workReview, graph, committee } = await withTenantTransaction(tenantId,
    { userId: auth.userId, isolation: "repeatable read", readOnly: true }, async (db, client) => {
      let work = snapshot.work;
      let workReview = snapshot.workReview;
      if (work) {
        const candidate = work;
        work = await withReadSavepoint(client, async () => {
          await requireVisibleWork(auth, candidate.work.id, db);
          await authorizeWorkAnswer(auth, candidate.work.id, candidate, client);
          return candidate;
        }).catch(error => withheld("work", error));
      }
      if (work && workReview?.documentReview) {
        const verifyAccess = workReview.verifyAccess;
        if (verifyAccess) {
          try { await withReadSavepoint(client, () => verifyAccess(client)); }
          catch { workReview = { documentReview: { status: "unavailable" } }; }
        }
        work = { ...work, documentReview: workReview.documentReview };
      }
      let graph = snapshot.graph;
      if (graph) {
        const candidate = graph;
        graph = await withReadSavepoint(client, async () => {
          await candidate.verifyAccess({ db, client });
          return candidate;
        }).catch(error => withheld("projection", error));
      }
      let committee = graph ? snapshot.decision?.committee ?? null : null;
      if (committee) {
        const candidate = committee;
        committee = await withReadSavepoint(client, async () => {
          await candidate.verifyAccess(client);
          return candidate;
        }).catch(error => withheld("ic", error));
      }
      return { work, workReview, graph, committee };
    });
  signal.throwIfAborted();

  const projection = graph?.projection ?? null;
  const underwriting = graph ? snapshot.decision?.underwriting ?? null : null;
  const ic = committee?.ic ?? null;
  const selectedCase = graph ? snapshot.decision?.underwritingVersion ?? null : null;
  const sources = { work, projection, underwriting, ic };
  const manifest = CanvasCutManifestSchema.parse({
    format: "centropy.canvas.cut.v1",
    selection, checkedAt: snapshot.checkedAt, unavailable: [...unavailable],
    versions: {
      work: work ? {
        payloadHash: hash(work), id: work.work.id, eventSequence: snapshot.workHead,
        planRevision: work.planRevisions.at(-1)?.revision ?? null, committeeCaseId: graph ? snapshot.decision?.workCase ?? null : null,
        ...(workReview?.documents ? { reviewDocuments: workReview.documents } : {}),
      } : null,
      projection: graph ? {
        payloadHash: hash(projection), authorityRevision: projection?.beliefView?.rights.revision,
        records: graph.bundle.world.provenance.map(({ entityType, entityId, entityVersion, snapshotHash }) =>
          ({ entityType, entityId, entityVersion, snapshotHash })),
        documents: graph.bundle.world.documents.map(doc => ({
          documentId: doc.id, versionId: doc.currentVersionId ?? null, contentHash: doc.currentContentHash ?? null,
        })),
        visibleWorkIds: graph.bundle.works.map(value => value.work.id),
      } : null,
      underwriting: underwriting && selectedCase ? { ...selectedCase, payloadHash: hash(underwriting) } : null,
      ic: committee && ic ? {
        payloadHash: hash(ic), caseId: ic.case.id, caseVersion: ic.case.version, voteSetVersion: ic.case.voteSetVersion,
        caseRecordVersion: ic.canvasRevision?.entityVersion, caseRecordHash: ic.canvasRevision?.snapshotHash,
        votingBasisVersion: ic.case.votingBasisVersion ?? null, investmentCaseId: ic.investmentCase.id,
        investmentCaseVersion: ic.investmentCase.version, configId: ic.committee.config.id,
        recommendationId: ic.case.currentRecommendationId ?? null, memoId: ic.case.currentMemoId ?? null,
        decisionId: ic.decision?.id ?? null, pinnedRun: committee.pinnedRun, evidence: committee.evidence,
      } : null,
    },
  });
  const signature = hash(manifest);
  readTrace.publish({ event: "issued", signature, unavailable: manifest.unavailable });
  return { signature, manifest, sources };
}
