import { z } from "zod";
import { createHash } from "node:crypto";
import { bindCanvasChoices, type CanvasChoices } from "./canvas-choices";
import { channel } from "node:diagnostics_channel";
import type { PoolClient } from "pg";
import { reconcileWorkStatus, withReadSavepoint, withTenantTransaction, workAggregate } from "@finnor/db";
import { readCompanyBrainCanvasCut } from "@finnor/private-equity/src/company-brain";
import { authorizeBeliefResources, authorizeBeliefSourceScopes } from "@finnor/private-equity/src/enterprise-beliefs";
import { readIcWorkspaceCanvasEvidence } from "@finnor/private-equity/src/ic-canvas-evidence";
import { getIcWorkspace, recheckCanvasPacketTx } from "@finnor/private-equity/src/ic-repository";
import { withPeReadClient } from "@finnor/private-equity/src/repository";
import type { PeMutationContext, PeWorldRootRef } from "@finnor/private-equity/src/types";
import { CanvasCutManifestSchema, type CanvasCutManifest, type CanvasOwner } from "../../../packages/shared-types/src/canvas-cut";
import { verifiedWorkDeck, verifiedWorkIcCase } from "../../../packages/shared-types/src/work-committee-links";
import { readStandingSettlement } from "../../../packages/db/standing-settlement";
import { authorizeCanvasIcRun, getUnderwritingRun } from "@finnor/private-equity/src/underwriting-repository";
import { isSignedWorkOwner, requestEmployee, requireVisibleWork } from "./work-access";
import { authorizeWorkAnswer, readWorkDocumentReview, readWorkOutcomePack } from "./work-presentation";

type Selection = { workId: string | null; root: PeWorldRootRef | null; icCaseId: string | null; icAsOf?: string | null | false };
type RunRef = NonNullable<CanvasCutManifest["versions"]["underwriting"]>["runs"][number];
const readTrace = channel("centropy.canvas.cut");
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const string = (value: unknown) => typeof value === "string" ? value : null;
const runRef = (run: Record<string, unknown>): RunRef => ({
  id: String(run.id), modelVersionId: String(run.modelVersionId), inputHash: String(run.inputHash), resultHash: String(run.resultHash),
});

type OwnerReads = {
  commercialReview?: (auth: PeMutationContext["auth"], workId: string, signal: AbortSignal) => Promise<unknown>;
  workVoteFence?: true;
};

export async function readCanvasCut(ctx: PeMutationContext, selection: Selection, signal: AbortSignal, owners: OwnerReads = {}) {
  const { auth } = ctx;
  const tenantId = auth.tenantId;
  const { root, workId } = selection;
  const past = typeof selection.icAsOf === "string" ? selection.icAsOf : undefined;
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
  // Read only for current deal and fund selections. The Work, document and owner must agree.
  // Do the independent owner's work outside the snapshot. Read its exact
  // bindings back in both transactions before including it in Work's digest.
  const proposed = workId && !past && (root?.entityType === "pe_deal" || root?.entityType === "pe_fund") && !unavailable.has("work") && owners.commercialReview
    ? await owners.commercialReview(auth, workId, signal).catch(() => null) : null;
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
        return { ...value,
          computeAdvice: undefined as Awaited<ReturnType<typeof import("./mission-production").readMissionAdvice>>,
          mandateProgress: undefined as import("../../../packages/shared-types/src/mission-ports").MandateRevision | undefined, canvasChoices: undefined as CanvasChoices | undefined, standingSettlement: await readStandingSettlement(tenantId, workId, requestEmployee(auth), db), documentReview: undefined as Awaited<ReturnType<typeof readWorkDocumentReview>>["documentReview"], outcomePack: await readWorkOutcomePack(db, tenantId, workId) };
      }).catch(error => withheld("work", error)) : null;
      const workHead = work && work.read.complete ? work.events.at(-1)?.seq ?? null
        : work ? (await client.query<{ seq: number }>(
          "SELECT seq FROM finnor_os.work_events WHERE work_id=$1 ORDER BY seq DESC LIMIT 1", [work.work.id],
        )).rows[0]?.seq ?? null : null;
      const workReview = work ? await withReadSavepoint(client, () => readWorkDocumentReview(auth, work, signal, false, { db, client }))
        .catch(() => ({ documentReview: { status: "unavailable" as const }, documents: undefined, verifyAccess: undefined })) : null;
      const mandateVersion = work && !past && (work.objectiveLoop?.successCondition as { economic?: unknown } | undefined)?.economic
        ? (await client.query<{ version: string }>(`SELECT xmin::text AS version FROM finnor_os.work_mandate_watches
            WHERE tenant_id=$1 AND work_id=$2`, [tenantId, workId])).rows[0]?.version
        : undefined;
      const workRead = { work, workHead, workReview, checkedAt, mandateVersion };
      if (!root) return { ...workRead, graph: null, decision: null };
      signal.throwIfAborted();
      const graph = await withReadSavepoint(client, () => withPeReadClient(ctx, client, () =>
        readCompanyBrainCanvasCut(ctx, root, { db, client, work }))).catch(error => withheld("projection", error));
      if (!graph) { withheld("underwriting"); if (selection.icAsOf !== false) withheld("ic"); return { ...workRead, graph, decision: null }; }

      const dealId = root.entityType === "pe_deal" ? root.entityId : null;
      const workCase = verifiedWorkIcCase(work, dealId) ?? verifiedWorkDeck(work, dealId)?.caseId ?? null;
      const icId = selection.icAsOf === false ? null : (dealId && selection.icCaseId) || workCase
        || graph.projection.nodes.find(node => node.type === "pe_ic_case")?.ref.id || null;
      const readIc = async () => {
        if (!icId) return null;
        const ic = (past ? undefined : graph.bundle.ic.find(value => value.case.id === icId))
          ?? await withPeReadClient(ctx, client, () => getIcWorkspace(ctx, { icCaseId: icId, includeCanvasRevision: true, allowSupersededExhibit: true, asOf: past }));
        if (dealId && ic.case.dealId !== dealId) return withheld("ic");
        if (!graph.bundle.world.investmentCases.some(value => value.id === ic.case.investmentCaseId
          && (past || value.version === ic.investmentCase.version))) return withheld("ic");
        const graphCase = graph.bundle.world.provenance.find(ref => ref.entityType === "pe_ic_case" && ref.entityId === icId);
        if (!ic.canvasRevision || (!past && graphCase && (graphCase.entityVersion !== ic.canvasRevision.entityVersion
          || graphCase.snapshotHash !== ic.canvasRevision.snapshotHash))) return withheld("ic");
        const pinnedRun = ic.underwriting ? runRef(ic.underwriting.run) : null;
        if (ic.case.primaryUnderwritingRunId && pinnedRun?.id !== ic.case.primaryUnderwritingRunId) return withheld("ic");
        const evidence = (!past ? graph.committees.get(icId) : null)
          ?? await readIcWorkspaceCanvasEvidence(client, tenantId, ic);
        if (!evidence || (!past && !ic.packetRevision)) return withheld("ic");
        if (past && (ic.asOf !== past || ic.packetRevision || Object.values(ic.controls).some(Boolean))) return withheld("ic");
        const verifyAccess = async (currentClient: PoolClient) => {
          await recheckCanvasPacketTx(currentClient, tenantId, ic);
          if ((past || !graph.committees.has(icId)) && pinnedRun && !graph.verifiedWorkspaceRunIds.has(pinnedRun.id)) {
            await authorizeCanvasIcRun(ctx, currentClient, ic);
          }
          const resources = [
            { type: "pe_ic_case", id: icId },
            ...(evidence?.documents.map(ref => ({ type: "document", id: ref.documentId })) ?? []),
            ...(evidence?.evidence.map(ref => ({ type: "evidence_source", id: ref.sourceId })) ?? []),
          ].filter(ref => !graph.resourceKeys.has(`${ref.type}:${ref.id}`));
          const sources = evidence?.evidence.map(ref => ref.sourceId).filter(id => !graph.sourceIds.has(id)) ?? [];
          // The graph has already authorized its shared dependencies in this permission snapshot.
          if (sources.length || evidence?.evidence.length) await authorizeBeliefSourceScopes(ctx, root, sources, currentClient, evidence?.evidence.map(ref => ref.pinnedVersionId));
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
      const workspace = caseId ? graph.bundle.underwriting.find(value => value.investmentCaseId === caseId)?.workspace
        ?? withheld("underwriting") : null;
      // A reviewed run may have rolled out of the current workspace's bounded list.
      // Resolve only its exact authorized owner read; never substitute the newest run.
      const pinId = committee?.pinnedRun?.id;
      const listed = (workspace?.runs as Array<Record<string,unknown>> | undefined) ?? [];
      const invalidated = (workspace?.invalidatedRuns as Array<Record<string,unknown>> | undefined) ?? [];
      const exactPin = workspace && pinId && ![...listed, ...invalidated].some(row => row.id === pinId)
        ? await withReadSavepoint(client, () => withPeReadClient(ctx, client, () => getUnderwritingRun(ctx, pinId))).catch(() => null)
        : null;
      const underwriting = workspace ? { ...workspace, ...(exactPin ? { exactPin } : {}) } as Record<string, unknown> : null;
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
      )) || (!past && committee && versions.underwriting && versions.underwriting.investmentCaseVersion !== committee.ic.investmentCase.version);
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
  // Recheck live committee dependencies and the selected Work head as well.
  // This is a read fence. The mutation owner must still compare the packet.
  signal.throwIfAborted();
  const mission = !past && workId && (snapshot.work?.objectiveLoop?.successCondition as { economic?: unknown } | undefined)?.economic
    ? await (await import("../../../packages/orchestration/src/mandate-progress")).readMandateProgress(auth, workId).catch(() => null)
    : null;
  const advice = mission && workId && isSignedWorkOwner(auth) && process.env.FINNOR_MISSION_OBSERVER_PUBLIC_KEY
    ? await (await import("./mission-production")).readMissionAdvice(auth, workId, mission)
    : undefined;
  signal.throwIfAborted();
  const { work, workReview, graph, underwriting, committee } = await withTenantTransaction(tenantId,
    { userId: auth.userId, isolation: "repeatable read", readOnly: true }, async (db, client) => {
      let work = snapshot.work;
      let workReview = snapshot.workReview;
      if (work) {
        const candidate = work;
        work = await withReadSavepoint(client, async () => {
          await requireVisibleWork(auth, candidate.work.id, db);
          await authorizeWorkAnswer(auth, candidate.work.id, candidate, client);
          if (mission) {
            const binding = await client.query(`SELECT 1 FROM finnor_os.work_mandate_watches m
              JOIN finnor_os.works w ON w.tenant_id=m.tenant_id AND w.id=m.work_id
              WHERE m.tenant_id=$1 AND m.work_id=$2 AND m.revision=$3 AND m.xmin::text=$5
                AND coalesce(w.current_owner_id,w.created_by)=$4`,
              [tenantId, candidate.work.id, mission.revision, requestEmployee(auth), snapshot.mandateVersion]);
            if (!binding.rowCount) return withheld("work");
            candidate.mandateProgress = mission;
          }
          if (snapshot.decision?.committee || proposed || mission) {
            const head = await client.query<{ seq: number }>(
              "SELECT seq FROM finnor_os.work_events WHERE tenant_id=$1 AND work_id=$2 ORDER BY seq DESC LIMIT 1",
              [tenantId, candidate.work.id]);
            if ((head.rows[0]?.seq ?? null) !== snapshot.workHead) return withheld("work");
          }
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
          await withPeReadClient(ctx, client, () => candidate.verifyAccess({ db, client }));
          return candidate;
        }).catch(error => withheld("projection", error));
      }
      if (!graph && snapshot.graph) {
        if (snapshot.decision?.underwriting) withheld("underwriting");
        if (snapshot.decision?.committee) withheld("ic");
      }
      let committee = graph ? snapshot.decision?.committee ?? null : null;
      if (committee) {
        const candidate = committee;
        committee = await withReadSavepoint(client, async () => {
          await candidate.verifyAccess(client);
          return candidate;
        }).catch(error => withheld("ic", error));
      }
      let underwriting = graph ? snapshot.decision?.underwriting ?? null : null;
      if (underwriting?.exactPin) {
        // An exact run outside the bounded list did not participate in the graph's
        // authority recheck. Qualify that owner's inputs again before returning its result.
        const pin = runRef(underwriting.exactPin as Record<string, unknown>);
        const current = await withReadSavepoint(client, () => withPeReadClient(ctx, client, () =>
          getUnderwritingRun(ctx, pin.id))).catch(() => null);
        if (!current || hash(runRef(current)) !== hash(pin)) {
          const { exactPin: _withheld, ...workspace } = underwriting;
          underwriting = workspace;
        }
      }
      if (proposed && work?.read.complete && graph && graph.projection.beliefView && !past) {
        const plan = work.planRevisions.at(-1);
        const documents = graph.bundle.world.documents.map(doc => ({
          documentId: string(doc.id) ?? "", versionId: string(doc.currentVersionId), contentHash: string(doc.currentContentHash),
        }));
        // A privately uploaded Work document need not be a fund-wide graph node.
        // Pin that document separately without expanding the graph's visibility.
        if (root?.entityType === "pe_fund") {
          const wake = z.object({sourcingDecision:z.object({documentId:z.uuid()})})
            .safeParse(plan?.planningSnapshot).data?.sourcingDecision;
          if (wake && !documents.some(doc => doc.documentId === wake.documentId)) {
            const current = await withReadSavepoint(client, async () => client.query<{
              documentId:string;versionId:string;contentHash:string;
            }>(`SELECT d.id AS "documentId",h.version_id AS "versionId",v.byte_sha256 AS "contentHash"
              FROM finnor_os.documents d JOIN finnor_os.document_version_heads h
                ON h.tenant_id=d.tenant_id AND h.document_id=d.id AND h.kind='current' AND h.head_key='default'
              JOIN finnor_os.document_versions v ON v.tenant_id=h.tenant_id AND v.document_id=d.id AND v.id=h.version_id
              WHERE d.tenant_id=$1 AND d.id=$2 AND d.created_by=$3 AND d.archived_at IS NULL LIMIT 2`,
              [tenantId,wake.documentId,requestEmployee(auth)])).catch(() => null);
            if (current?.rows.length === 1) documents.push(current.rows[0]!);
          }
        }
        const choices = bindCanvasChoices(proposed, {
          tenantId, employeeId: requestEmployee(auth) ?? "", workId: work.work.id, checkedAt: snapshot.checkedAt,
          authorityRevision: graph.projection.beliefView.rights.revision,
          plans: work.planRevisions, documents,
        });
        if (choices && plan && plan.plannerAttemptId === choices.plannerAttemptId && plan.workInputId === choices.workInputId
          && plan.objectiveLoopId === choices.objectiveLoopId) {
          const valid = await withReadSavepoint(client, async () => {
            const { remaining, documentId, versionId, planRevisionId, workId, employeeId, deadlineAt, latestExclusive } = choices;
            const row = await client.query(`
              SELECT 1 FROM finnor_os.work_plan_revisions p
              JOIN finnor_os.work_objective_loops l ON l.tenant_id=p.tenant_id AND l.id=p.objective_loop_id AND l.work_id=p.work_id
              JOIN finnor_os.works w ON w.tenant_id=p.tenant_id AND w.id=p.work_id
              WHERE p.tenant_id=$1 AND p.work_id=$2 AND p.id=$3 AND p.status='active'
                AND p.work_input_id=finnor_os.current_work_input_id(p.tenant_id,p.work_id)
                AND p.semantic_hash=$4 AND coalesce(w.current_owner_id,w.created_by)=$5
                AND w.status NOT IN ('failed','completed','cancelled')
                AND l.state IN ('continue','waiting','awaiting_approval') AND l.deadline_at=$6::timestamptz
                AND l.max_steps-l.step_count=$7 AND l.max_queries-l.query_count=$8
                AND l.max_actions-l.action_count=$9 AND l.max_estimated_cost_micros-l.reserved_estimated_cost_micros=$10
                AND l.revision::text=p.planning_snapshot->'sourcingDecision'->>'objectiveRevision'
                AND p.planning_snapshot->'sourcingDecision'->>'digest'=$11 AND clock_timestamp()<$12::timestamptz
                AND EXISTS (SELECT 1 FROM finnor_os.document_version_heads h
                  WHERE h.tenant_id=p.tenant_id AND h.document_id=$13 AND h.version_id=$14
                  AND h.kind='current' AND h.head_key='default')`,
              [tenantId, workId, planRevisionId, plan.semanticHash, employeeId, deadlineAt,
                remaining.steps, remaining.queries, remaining.actions, remaining.estimatedCostMicros,
                choices.decisionDigest, latestExclusive, documentId, versionId]);
            return row.rowCount === 1;
          }).catch(() => false);
          if (valid && root?.entityType === "pe_fund") {
            const context = z.object({ businessRoot:z.unknown().optional(), selectedEntities:z.array(z.unknown()).optional(),
              focusedEntity:z.unknown().optional() }).safeParse(work.work.activeContext).data;
            const selected = context?.businessRoot ?? context?.focusedEntity ??
              (context?.selectedEntities?.length === 1 ? context.selectedEntities[0] : null);
            if (z.object({entityType:z.literal("pe_fund"),entityId:z.literal(root.entityId)}).safeParse(selected).success)
              work = { ...work, canvasChoices: choices };
          } else if (valid) work = { ...work, canvasChoices: choices };
        }
      }
      return { work, workReview, graph, underwriting, committee };
    });
  signal.throwIfAborted();

  const projection = graph?.projection ?? null;
  const ic = committee?.ic && owners.workVoteFence && !past && work && projection?.beliefView
    ? { ...committee.ic, reviewedWork: { workId: work.work.id, eventSequence: snapshot.workHead,
      planRevision: work.planRevisions.at(-1)?.revision ?? null, authorityRevision: projection.beliefView.rights.revision } }
    : committee?.ic ?? null;
  const selectedCase = graph ? snapshot.decision?.underwritingVersion ?? null : null;
  if (work?.mandateProgress && advice && advice.validUntil > Date.now() &&
      work.mandateProgress.revision === advice.revision) work.computeAdvice = advice;
  const sources = { work, projection, underwriting, ic };
  const manifest = CanvasCutManifestSchema.parse({
    format: "centropy.canvas.cut.v1",
    selection, checkedAt: snapshot.checkedAt, unavailable: [...unavailable],
    versions: {
      work: work ? {
        payloadHash: hash(work), id: work.work.id, eventSequence: snapshot.workHead,
        planRevision: work.planRevisions.at(-1)?.revision ?? null, committeeCaseId: graph ? snapshot.decision?.workCase ?? null : null,
        ...(work.canvasChoices && root?.entityType === "pe_fund" ? { commercialDocument: {
          documentId:work.canvasChoices.documentId, versionId:work.canvasChoices.versionId, contentHash:work.canvasChoices.sourceByteSha256,
        } } : {}),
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
        payloadHash: hash(ic), packetRevisionId: ic.packetRevision?.id ?? null, caseId: ic.case.id, caseVersion: ic.case.version, voteSetVersion: ic.case.voteSetVersion,
        caseRecordVersion: ic.canvasRevision?.entityVersion, caseRecordHash: ic.canvasRevision?.snapshotHash,
        votingBasisVersion: ic.case.votingBasisVersion ?? null, investmentCaseId: ic.investmentCase.id,
        investmentCaseVersion: ic.investmentCase.version, configId: ic.committee.config.id,
        recommendationId: ic.case.currentRecommendationId ?? null, memoId: ic.case.currentMemoId ?? null,
        decisionId: ic.decision?.id ?? null, pinnedRun: committee.pinnedRun, evidence: committee.evidence,
      } : null,
    },
  });
  // Content address, not an authority token. Authentication is provided by the signed request;
  // writes still require the current IC owner’s independent packet and actor checks.
  const signature = hash(manifest);
  readTrace.publish({ event: "issued", signature, unavailable: manifest.unavailable });
  return { signature, manifest, sources };
}
