import type { Db } from "@finnor/db";
import { ArtifactError, getArtifact, getArtifactSummary, type ArtifactActor } from "@finnor/artifacts/service";
import {
  ARTIFACT_WINDOW_SIZE, artifactInspectionWindow, locateArtifactAnchor, prepareArtifactInspection, type ArtifactInspection,
} from "@finnor/artifacts/inspection";
import { chunkedArtifactInspection } from "@finnor/artifacts/inspection-store";
import { InspectionCache } from "./inspection-cache";

const inspections = new InspectionCache<ArtifactInspection>(64 * 1024 * 1024, 12, 5 * 60_000);
const key = (tenantId: string, documentId: string, versionId: string, hash: string) =>
  JSON.stringify([tenantId, documentId, versionId, hash]);

type ArtifactSummary = Awaited<ReturnType<typeof getArtifactSummary>>;

/** Routes check current document visibility before accessing this immutable index. */
async function inspectionReader(actor: ArtifactActor, documentId: string, artifact: ArtifactSummary, db: Db) {
  const versionId = artifact.version.id;
  const { kind, semanticHash } = artifact.semantic;
  if (artifact.inspection) {
    return chunkedArtifactInspection(db, actor.tenantId, { documentId, versionId, semanticHash }, kind, artifact.inspection);
  }
  const cacheKey = key(actor.tenantId, documentId, versionId, semanticHash);
  let index = inspections.get(cacheKey);
  if (!index) {
    const ir = artifact.legacyIr ?? (await getArtifact(actor, documentId, versionId, db)).ir;
    if (ir.semanticHash !== semanticHash) throw new ArtifactError("INSPECTION_VERSION_MISMATCH");
    index = prepareArtifactInspection(documentId, versionId, ir);
    inspections.set(cacheKey, index, index.weight);
  }
  const exact = index;
  return {
    identity: exact.identity,
    sections: exact.sections,
    initialSection: exact.initialSection,
    window: (section: string, range: string, offset: number) => artifactInspectionWindow(exact, section, range, offset),
    locate: (anchorId: string, anchorHash: string) => locateArtifactAnchor(exact, anchorId, anchorHash),
  };
}

export async function openArtifactInspection(actor: ArtifactActor, documentId: string, artifact: ArtifactSummary, query: URLSearchParams, db: Db) {
  const reader = await inspectionReader(actor, documentId, artifact, db);
  const expectedHash = query.get("semanticHash");
  const section = query.get("section");
  const range = query.get("range") ?? "";
  let first;
  if (section && range.length <= 32 && (expectedHash === "" || expectedHash === reader.identity.semanticHash)) {
    try {
      first = await reader.window(section, range, Number(query.get("offset") ?? "0"));
    } catch (error) {
      if (!(error instanceof ArtifactError)) throw error;
      // Saved coordinates can fall outside a newer version. Open its first window.
    }
  }
  return {
    ...reader.identity,
    sections: reader.sections,
    windowSize: ARTIFACT_WINDOW_SIZE,
    first: first ?? await reader.window(reader.initialSection, "", 0),
  };
}

export async function readArtifactInspection(actor: ArtifactActor, documentId: string, versionId: string, hash: string, db: Db) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new ArtifactError("INVALID_INSPECTION_HASH");
  const artifact = await getArtifactSummary(actor, documentId, versionId, db);
  if (artifact.semantic.semanticHash !== hash) throw new ArtifactError("INSPECTION_VERSION_MISMATCH");
  return inspectionReader(actor, documentId, artifact, db);
}
