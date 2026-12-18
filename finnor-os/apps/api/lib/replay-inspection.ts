import { createHash } from "node:crypto";
import { causalReplayProjection, type CausalReplayViewer } from "@finnor/read-models";
import { InspectionCache } from "./inspection-cache";

export const REPLAY_WINDOW_SIZE = 24;
export const replayViews = ["path", "moments", "gaps"] as const;
export type ReplayView = typeof replayViews[number];

function prepareReplay(replay: NonNullable<Awaited<ReturnType<typeof causalReplayProjection>>>) {
  const { asOf, ...durable } = replay;
  const revision = createHash("sha256").update(JSON.stringify(durable)).digest("hex");
  const nodes = new Map(replay.nodes.map(node => [node.id, node]));
  const path = replay.edges.map(edge => ({
    id: edge.id,
    from: nodes.get(edge.from)?.title ?? "Source node unavailable",
    to: nodes.get(edge.to)?.title ?? "Target node unavailable",
    fromStage: nodes.get(edge.from)?.stage ?? null,
    toStage: nodes.get(edge.to)?.stage ?? null,
    relation: edge.relation, certainty: edge.certainty,
    explanation: edge.explanation, evidenceCount: edge.evidenceRefs.length,
  }));
  const moments = replay.moments.map(moment => ({
    at: moment.at, headline: moment.headline, stage: moment.stage, nodeCount: moment.nodeIds.length,
  }));
  const gaps = [...new Set([...replay.explanation.gaps, ...replay.completeness.missing])];
  const { gaps: _gaps, ...explanation } = replay.explanation;
  const { status, provenEdges, missingEdges } = replay.completeness;
  return {
    sections: { path, moments, gaps },
    plan: {
      revision, asOf, windowSize: REPLAY_WINDOW_SIZE,
      work: { id: replay.work.id, objective: replay.work.objective, status: replay.work.status },
      explanation, completeness: { status, provenEdges, missingEdges },
      truncated: replay.truncated, readOnlyGuarantee: replay.readOnlyGuarantee,
      totals: { path: path.length, moments: moments.length, gaps: gaps.length },
    },
  };
}

type Inspection = ReturnType<typeof prepareReplay>;
const inspections = new InspectionCache<Inspection>(24 * 1024 * 1024, 48, 5 * 60_000);
const key = (tenantId: string, workId: string, viewer: CausalReplayViewer, revision: string) =>
  JSON.stringify([tenantId, workId, viewer.userId, viewer.role, revision]);

/** The Work route checks current visibility on every request, including hits.
 * A different process may reconstruct the same revision from durable facts. */
export async function readReplayInspection(tenantId: string, workId: string, viewer: CausalReplayViewer, revision?: string) {
  const cached = revision && inspections.get(key(tenantId, workId, viewer, revision));
  if (cached) return cached;
  const replay = await causalReplayProjection(tenantId, workId, viewer);
  if (!replay) return null;
  const inspection = prepareReplay(replay);
  if (revision && inspection.plan.revision !== revision) return inspection;

  const snapshotKey = key(tenantId, workId, viewer, inspection.plan.revision);
  // Other reads may observe the same durable facts. Preserve the observation
  // timestamp and first view of the pinned snapshot while it is cached.
  const existing = inspections.get(snapshotKey);
  if (existing) return existing;
  const weight = Buffer.byteLength(JSON.stringify(inspection)) * 2 +
    (inspection.plan.totals.path + inspection.plan.totals.moments + inspection.plan.totals.gaps) * 384;
  inspections.set(snapshotKey, inspection, weight);
  return inspection;
}

export function replayInspectionWindow(inspection: Inspection, view: ReplayView, offset: number) {
  const items = inspection.sections[view];
  return {
    workId: inspection.plan.work.id, revision: inspection.plan.revision, section: view, offset,
    total: items.length, items: items.slice(offset, offset + REPLAY_WINDOW_SIZE),
  };
}
