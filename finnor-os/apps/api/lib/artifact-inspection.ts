import type { Db } from "@finnor/db";
import {
  ARTIFACT_WINDOW_SIZE, ArtifactError, artifactInspectionWindow, getArtifact, prepareArtifactInspection,
  type ArtifactActor, type ArtifactInspection,
} from "@finnor/artifacts";
import { InspectionCache } from "./inspection-cache";

const inspections = new InspectionCache<ArtifactInspection>(64 * 1024 * 1024, 12, 5 * 60_000);
const key = (tenantId: string, documentId: string, versionId: string, hash: string) =>
  JSON.stringify([tenantId, documentId, versionId, hash]);

/** Routes check current document visibility before accessing this immutable index. */
export function openArtifactInspection(tenantId: string, documentId: string, artifact: Awaited<ReturnType<typeof getArtifact>>, query: URLSearchParams) {
  const versionId = artifact.version.id;
  const cacheKey = key(tenantId, documentId, versionId, artifact.ir.semanticHash);
  const index = inspections.get(cacheKey) ?? prepareArtifactInspection(documentId, versionId, artifact.ir);
  inspections.set(cacheKey, index, index.weight);
  let first = artifactInspectionWindow(index, index.initialSection, "", 0);
  const expectedHash = query.get("semanticHash");
  const section = query.get("section");
  const range = query.get("range") ?? "";
  if (section && range.length <= 32 && (expectedHash === "" || expectedHash === index.identity.semanticHash)) {
    try {
      first = artifactInspectionWindow(index, section, range, Number(query.get("offset") ?? "0"));
    } catch (error) {
      if (!(error instanceof ArtifactError)) throw error;
      // Saved coordinates can fall outside a newer version. Open its first window.
    }
  }
  return {
    ...index.identity,
    sections: index.sections,
    windowSize: ARTIFACT_WINDOW_SIZE,
    first,
  };
}

export async function readArtifactInspection(actor: ArtifactActor, documentId: string, versionId: string, hash: string, db: Db) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new ArtifactError("INVALID_INSPECTION_HASH");
  const cacheKey = key(actor.tenantId, documentId, versionId, hash);
  const cached = inspections.get(cacheKey);
  if (cached) return cached;

  const artifact = await getArtifact(actor, documentId, versionId, db);
  if (artifact.ir.semanticHash !== hash) throw new ArtifactError("INSPECTION_VERSION_MISMATCH");
  const index = prepareArtifactInspection(documentId, versionId, artifact.ir);
  inspections.set(cacheKey, index, index.weight);
  return index;
}
