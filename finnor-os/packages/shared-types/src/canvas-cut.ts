import { z } from "zod";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.object({ payloadHash: digest });
const documentHead = z.object({
  documentId: z.string(), versionId: z.string().nullable(), contentHash: z.string().nullable(),
});
const runRef = z.object({
  id: z.string(), modelVersionId: z.string(), inputHash: z.string(), resultHash: z.string(),
});
const sourceVersion = z.object({
  pinnedVersionId: z.string(), pinnedContentHash: z.string(),
  currentVersionId: z.string().nullable(), currentContentHash: z.string().nullable(),
});
export const CanvasIcEvidenceSchema = z.object({
  revision: digest,
  documents: z.array(sourceVersion.extend({ documentId: z.string() })),
  evidence: z.array(sourceVersion.extend({ sourceId: z.string() })),
  historical: z.boolean(),
});
export const CanvasCutManifestSchema = z.object({
  format: z.literal("centropy.canvas.cut.v1"),
  selection: z.object({
    workId: z.string().nullable(),
    root: z.object({ entityType: z.string(), entityId: z.string() }).nullable(),
    icCaseId: z.string().nullable(),
    icAsOf: z.union([z.string(), z.literal(false)]).nullable().optional(),
  }),
  checkedAt: z.string(),
  versions: z.object({
    work: revision.extend({
      id: z.string(), eventSequence: z.number().nullable(), planRevision: z.number().nullable(),
      committeeCaseId: z.string().nullable(), reviewDocuments: z.array(documentHead).optional(), commercialDocument: documentHead.optional(),
    }).nullable(),
    projection: revision.extend({
      authorityRevision: z.number(),
      records: z.array(z.object({ entityType: z.string(), entityId: z.string(), entityVersion: z.number(), snapshotHash: z.string() })),
      documents: z.array(documentHead),
      visibleWorkIds: z.array(z.string()),
    }).nullable(),
    underwriting: revision.extend({
      investmentCaseId: z.string(), investmentCaseVersion: z.number(), runs: z.array(runRef),
    }).nullable(),
    ic: revision.extend({
      caseId: z.string(), caseVersion: z.number(), voteSetVersion: z.number(),
      caseRecordVersion: z.number(), caseRecordHash: digest,
      votingBasisVersion: z.number().nullable(), investmentCaseId: z.string(), investmentCaseVersion: z.number(),
      packetRevisionId: z.string().regex(/^sha256:[a-f0-9]{64}$/).nullable(),
      configId: z.string(), recommendationId: z.string().nullable(), memoId: z.string().nullable(),
      decisionId: z.string().nullable(), pinnedRun: runRef.nullable(), evidence: CanvasIcEvidenceSchema.nullable(),
    }).nullable(),
  }),
  unavailable: z.array(z.enum(["work", "projection", "underwriting", "ic"])),
});
export const CanvasCutEnvelopeSchema = z.object({
  signature: digest,
  manifest: CanvasCutManifestSchema,
  sources: z.object({ work: z.unknown(), projection: z.unknown(), underwriting: z.unknown(), ic: z.unknown() }),
});
export type CanvasCutManifest = z.infer<typeof CanvasCutManifestSchema>;
export type CanvasIcEvidence = z.infer<typeof CanvasIcEvidenceSchema>;
export type CanvasOwner = keyof CanvasCutManifest["versions"];
