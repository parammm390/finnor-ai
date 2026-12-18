import { z } from "zod";
import { interpret, loadArtifactIRSnapshot, patchPresentation, patchWorkbook, saveArtifactIRSnapshot } from "@finnor/artifacts";
import { lockTenantMaterialCutTx, type Db } from "@finnor/db";
import { appendDocumentVersion, loadDocumentVersion, recordBusinessEvent } from "@finnor/data-platform";
import { OfficePackage, semanticHash, type SemanticIR } from "@finnor/ooxml";
import type { Client } from "pg";
import { peTransaction } from "./repository";
import { PeDomainError, type PeMutationContext } from "./types";

const uuid = z.string().uuid();
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const packetEditLimit = 4_096;
const exactVersion = z.object({ documentId: uuid, versionId: uuid }).strict();
const basisSchema = z.object({
  caseVersion: z.number().int().positive(),
  workId: uuid,
  workbook: exactVersion,
  deck: exactVersion,
}).strict();
const editSchema = z.object({
  id: uuid,
  cells: z.array(z.object({
    sheetId: z.string().min(1).max(80), address: z.string().regex(/^[A-Z]{1,3}[1-9][0-9]{0,6}$/),
    expectedHash: hash, value: z.union([z.number().finite(), z.string().max(4_000), z.boolean(), z.null()]),
  }).strict()).min(1).max(16),
  sections: z.array(z.object({
    anchor: z.string().min(1).max(512), expectedHash: hash, text: z.string().max(4_000),
  }).strict()).min(1).max(16),
}).strict();

export const IcArtifactPacketRequestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("stage"), basis: basisSchema, edits: z.array(editSchema).min(1).max(256) }).strict(),
  z.object({ action: z.literal("compose"), basis: basisSchema, editIds: z.array(uuid).min(1).max(packetEditLimit) }).strict(),
]);

type Basis = z.infer<typeof basisSchema>;
type Edit = z.infer<typeof editSchema>;
type Request = z.infer<typeof IcArtifactPacketRequestSchema>;
type CaseRow = { version: number; state: string; deal_id: string; committee_config_version_id: string };
type EditRow = { id: string; author_id: string; basis_hash: string; edit: Edit; active: boolean };
type Conflict = "STALE_ANCHOR" | "CITED_ANCHOR_REQUIRES_REVIEW" | "OVERLAPPING_EDIT_SET" | "AUTHOR_AUTHORITY_ENDED";
type Outcome = { id: string; authorId: string; status: "included" } | { id: string; authorId: string; status: "conflict"; code: Conflict };
type Receipt = { caseId: string; basis: Basis; workbook: Basis["workbook"]; deck: Basis["deck"]; workbookChanges: string[]; outcomes: Outcome[] };
type PacketRow = { request_hash: string; receipt: Receipt };

const ACTIVE = new Set(["PREPARING", "READY_FOR_REVIEW", "QUESTIONS_OPEN", "READY_FOR_VOTE"]);
const citationSource = "ic_artifact_packet";

function requirePacket(condition: unknown, code: string, message: string): asserts condition {
  if (!condition) throw new PeDomainError(code, message);
}

async function caseBasis(client: Client, ctx: PeMutationContext, caseId: string, version: number, lock?: "share" | "update") {
  const row = (await client.query<CaseRow>(
    `SELECT c.version,c.state,c.deal_id,c.committee_config_version_id
       FROM finnor_os.pe_ic_cases c JOIN finnor_os.pe_deals d ON d.tenant_id=c.tenant_id AND d.id=c.deal_id
      WHERE c.tenant_id=$1 AND c.id=$2 AND d.status='active' AND d.archived_at IS NULL
      ${lock === "update" ? "FOR UPDATE OF c" : lock === "share" ? "FOR SHARE OF c" : ""}`,
    [ctx.auth.tenantId, caseId],
  )).rows[0];
  requirePacket(row, "IC_PACKET_CASE_NOT_FOUND", "The active Deal and IC Case are required");
  requirePacket(row.version === version && ACTIVE.has(row.state), "IC_STALE_PRECONDITION", "Review the current IC Case before preparing a packet");
  return row;
}

async function requireReviewer(client: Client, ctx: PeMutationContext, committeeId: string, caseId: string) {
  const member = await client.query(
    `SELECT 1 FROM finnor_os.pe_ic_committee_membership_versions m
       JOIN finnor_os.users u ON u.tenant_id=m.tenant_id AND u.id=m.employee_id AND u.status='active'
      WHERE m.tenant_id=$1 AND m.committee_config_version_id=$2 AND m.employee_id=$3 AND m.voting_eligible
        AND m.effective_from<=clock_timestamp() AND (m.effective_until IS NULL OR m.effective_until>clock_timestamp())
        AND NOT coalesce((SELECT r.recused FROM finnor_os.pe_ic_case_recusals r
          WHERE r.tenant_id=m.tenant_id AND r.ic_case_id=$4 AND r.employee_id=m.employee_id
          ORDER BY r.revision DESC LIMIT 1),false)`,
    [ctx.auth.tenantId, committeeId, ctx.auth.employeeId, caseId],
  );
  requirePacket(member.rowCount === 1, "IC_PACKET_REVIEW_AUTHORITY_REQUIRED", "An eligible member of the pinned committee must prepare or select this packet");
}

async function requireExactSources(client: Client, tenant: string, caseId: string, dealId: string, basis: Basis) {
  const source = await client.query(
    `SELECT 1
       FROM finnor_os.domain_actions action
       JOIN finnor_os.business_effects effect ON effect.tenant_id=action.tenant_id AND effect.domain_action_id=action.id
       JOIN finnor_os.pe_document_links link ON link.tenant_id=action.tenant_id AND link.id::text=effect.observed_result->'canonicalState'->>'id'
       JOIN finnor_os.pe_ic_cases ic ON ic.tenant_id=link.tenant_id AND ic.id=link.entity_id
       JOIN finnor_os.underwriting_runs run ON run.tenant_id=ic.tenant_id AND run.id=ic.primary_underwriting_run_id
      WHERE action.tenant_id=$1 AND action.work_id=$2 AND action.status='completed' AND action.action_type='create_ic_deck_draft'
        AND effect.status='verified' AND effect.verification->>'state'='verified'
        AND effect.observed_result->'canonicalState'->>'documentVersionId'=$3
        AND effect.observed_result->'canonicalState'->>'sourceUnderwritingRunId'=run.id::text
        AND run.status='SUCCEEDED' AND run.validity='VALID'
        AND (effect.observed_result->'canonicalState'->>'sourceMemoId') IS NOT DISTINCT FROM ic.current_memo_id::text
        AND (effect.observed_result->'canonicalState'->>'sourceRecommendationId') IS NOT DISTINCT FROM ic.current_recommendation_id::text
        AND link.deal_id=$4 AND link.entity_type='pe_ic_case' AND link.entity_id=$5 AND link.document_id=$6 AND link.archived_at IS NULL
        AND EXISTS (SELECT 1 FROM finnor_os.decision_receipts r WHERE r.tenant_id=$1 AND r.domain_action_id=action.id AND r.finalized_at IS NOT NULL AND r.failure IS NULL)
        AND EXISTS (SELECT 1 FROM finnor_os.pe_document_links w WHERE w.tenant_id=$1 AND w.deal_id=$4 AND w.document_id=$7
          AND w.archived_at IS NULL AND w.link_role IN ('source','governing','accepted','verification'))`,
    [tenant, basis.workId, basis.deck.versionId, dealId, caseId, basis.deck.documentId, basis.workbook.documentId],
  );
  requirePacket(source.rowCount === 1, "IC_PACKET_SOURCE_MISMATCH", "Use this Deal's workbook and the exact verified FINNOR Work deck");
  const heads = await client.query(
    `SELECT h.document_id FROM finnor_os.document_version_heads h
       JOIN finnor_os.documents d ON d.tenant_id=h.tenant_id AND d.id=h.document_id AND d.archived_at IS NULL
      WHERE h.tenant_id=$1 AND h.kind='current' AND h.head_key='default'
        AND ((h.document_id=$2 AND h.version_id=$3) OR (h.document_id=$4 AND h.version_id=$5))`,
    [tenant, basis.workbook.documentId, basis.workbook.versionId, basis.deck.documentId, basis.deck.versionId],
  );
  requirePacket(heads.rowCount === 2, "STALE_BRANCH_HEAD", "The workbook or Work deck advanced. Select its new exact basis");
}

async function packet(client: Client, tenant: string, caseId: string, version: number) {
  return (await client.query<PacketRow>(
    "SELECT request_hash,receipt FROM finnor_os.pe_ic_artifact_packets WHERE tenant_id=$1 AND ic_case_id=$2 AND case_version=$3",
    [tenant, caseId, version],
  )).rows[0];
}

function replay(row: PacketRow, requestHash: string) {
  requirePacket(row.request_hash === requestHash, "IC_PACKET_CASE_CONFLICT", "A packet has already been prepared on this exact case revision");
  return { ...row.receipt, replayed: true as const };
}

function keyForCell(cell: Edit["cells"][number]) {
  return `cell:${cell.sheetId}!${cell.address}`;
}

function requireDistinct(values: string[]) {
  requirePacket(new Set(values).size === values.length, "IC_PACKET_DUPLICATE_EDIT", "Edit sets and their targets must be distinct within a submission");
}

async function stage(ctx: PeMutationContext, caseId: string, request: Extract<Request, { action: "stage" }>) {
  const { basis, edits } = request;
  const tenant = ctx.auth.tenantId;
  requireDistinct(edits.map((edit) => edit.id));
  for (const edit of edits) {
    requireDistinct(edit.cells.map(keyForCell));
    requireDistinct(edit.sections.map((section) => section.anchor));
  }
  return peTransaction(ctx, async (_db, client) => {
    const process = await caseBasis(client, ctx, caseId, basis.caseVersion, "share");
    await requireExactSources(client, tenant, caseId, process.deal_id, basis);
    const basisHash = semanticHash(basis);
    const existingPacket = await packet(client, tenant, caseId, basis.caseVersion);
    if (!existingPacket) {
      await client.query(
        `INSERT INTO finnor_os.pe_ic_packet_edits(tenant_id,ic_case_id,case_version,id,author_id,basis_hash,edit,basis)
         SELECT $1,$2,$3,(value->>'id')::uuid,$4,$5,value,$7::jsonb FROM jsonb_array_elements($6::jsonb) value
         ON CONFLICT DO NOTHING`,
        [tenant, caseId, basis.caseVersion, ctx.auth.userId, basisHash, JSON.stringify([...edits].sort((a, b) => a.id.localeCompare(b.id))), JSON.stringify(basis)],
      );
    }
    const exact = await client.query(
      `SELECT 1 FROM jsonb_array_elements($6::jsonb) value JOIN finnor_os.pe_ic_packet_edits e ON e.id=(value->>'id')::uuid
        AND e.tenant_id=$1 AND e.ic_case_id=$2 AND e.case_version=$3 AND e.author_id=$4 AND e.basis_hash=$5 AND e.edit=value`,
      [tenant, caseId, basis.caseVersion, ctx.auth.userId, basisHash, JSON.stringify(edits)],
    );
    requirePacket(exact.rowCount === edits.length, "IC_PACKET_EDIT_CONFLICT", "The edit identity, source basis, or review window has changed");
    return { staged: edits.map((edit) => edit.id) };
  }, { isolation: "read committed" });
}

async function readSources(db: Db, tenant: string, basis: Basis) {
  async function read(reference: Basis["workbook"]) {
    const loaded = await loadDocumentVersion(db, tenant, reference.documentId, reference.versionId);
    requirePacket(loaded, "IC_PACKET_SOURCE_NOT_FOUND", "The exact artifact source could not be loaded");
    const snapshot = await loadArtifactIRSnapshot(db, tenant, reference.versionId);
    return { ...loaded, ir: snapshot?.ir ?? await interpret(loaded.bytes) };
  }
  const workbook = await read(basis.workbook);
  const deck = await read(basis.deck);
  requirePacket((workbook.ir.kind === "xlsx" || workbook.ir.kind === "xlsm") && deck.ir.kind === "pptx", "IC_PACKET_FORMAT_MISMATCH", "Select an XLSX or XLSM workbook and a PPTX deck");
  return { workbook, deck };
}

async function citedAnchors(client: Client, tenant: string, versionId: string) {
  return new Set((await client.query<{ anchor_id: string }>(
    "SELECT DISTINCT anchor_id FROM finnor_os.artifact_bindings WHERE tenant_id=$1 AND version_id=$2", [tenant, versionId],
  )).rows.map((row) => row.anchor_id));
}

export function composeIcArtifactEdits(workbook: SemanticIR, deck: SemanticIR, edits: EditRow[], citedCells: Set<string>, citedSections: Set<string>) {
  const cells = new Map(workbook.nodes.map((node) => [node.id, node]));
  const sections = new Map(deck.nodes.map((node) => [node.id, node]));
  const scopedCitations = deck.nodes.filter((node) => citedSections.has(node.id));
  const usedCells = new Set<string>();
  const usedSections = new Set<string>();
  const accepted: Edit[] = [];
  const outcomes: Outcome[] = edits.map(({ id, edit, author_id: authorId, active }) => {
    const cellKeys = edit.cells.map(keyForCell);
    const sectionKeys = edit.sections.map((item) => item.anchor);
    let code: Conflict | undefined;
    if (!active) code = "AUTHOR_AUTHORITY_ENDED";
    else if (edit.cells.some((item) => {
      const cell = cells.get(keyForCell(item));
      return cell?.hash !== item.expectedHash || cell.data.formula !== null;
    }) || edit.sections.some((item) => {
      const node = sections.get(item.anchor);
      return node?.hash !== item.expectedHash || node.kind !== "shape" || node.data.editable === false;
    })) code = "STALE_ANCHOR";
    else if (cellKeys.some((key) => citedCells.has(key)) || sectionKeys.some((key) => {
      const target = sections.get(key)!;
      return scopedCitations.some((node) => node.part === target.part && (node.path === target.path
        || node.path.startsWith(`${target.path}/`) || target.path.startsWith(`${node.path}/`)));
    })) code = "CITED_ANCHOR_REQUIRES_REVIEW";
    else if (cellKeys.some((key) => usedCells.has(key)) || sectionKeys.some((key) => usedSections.has(key))) code = "OVERLAPPING_EDIT_SET";
    if (code) return { id, authorId, status: "conflict", code };
    cellKeys.forEach((key) => usedCells.add(key));
    sectionKeys.forEach((key) => usedSections.add(key));
    accepted.push(edit);
    return { id, authorId, status: "included" };
  });
  return { accepted, outcomes };
}

async function retainReferences(client: Client, tenant: string, source: string, destination: string, before: SemanticIR, after: SemanticIR) {
  const changed = await client.query(
    `SELECT 1 FROM finnor_os.artifact_bindings binding
      LEFT JOIN jsonb_to_recordset($3::jsonb) anchor(id text, hash text) ON anchor.id=binding.anchor_id AND anchor.hash=binding.anchor_hash
      WHERE binding.tenant_id=$1 AND binding.version_id=$2 AND anchor.id IS NULL LIMIT 1`,
    [tenant, source, JSON.stringify(after.nodes.map(({ id, hash: digest }) => ({ id, hash: digest })))],
  );
  requirePacket(changed.rowCount === 0, "IC_PACKET_CITATION_CONFLICT", "A cited anchor changed. Review its exact source before composing the packet");
  await client.query(
    `INSERT INTO finnor_os.artifact_bindings(tenant_id,version_id,anchor_id,anchor_hash,target_kind,target_id,target_entity_type,target_anchor,actor_id,created_by)
     SELECT tenant_id,$3,anchor_id,anchor_hash,target_kind,target_id,target_entity_type,target_anchor,actor_id,created_by
       FROM finnor_os.artifact_bindings WHERE tenant_id=$1 AND version_id=$2`,
    [tenant, source, destination],
  );
  const targets = new Map(after.nodes.map((node) => [node.id, node.hash]));
  await client.query(
    `WITH sources AS (
       SELECT anchor_id,anchor_hash FROM finnor_os.artifact_comments WHERE tenant_id=$1 AND version_id=$2
       UNION SELECT anchor_id,anchor_hash FROM finnor_os.artifact_bindings WHERE tenant_id=$1 AND version_id=$2
     )
     INSERT INTO finnor_os.artifact_anchor_remaps(tenant_id,source_version_id,target_version_id,source_anchor_id,source_anchor_hash,target_anchor_id,target_anchor_hash,status,reason)
     SELECT $1,$2,$3,s.anchor_id,s.anchor_hash,CASE WHEN a.target IS NOT NULL THEN s.anchor_id END,a.target,
            CASE WHEN a.target IS NOT NULL THEN 'exact' ELSE 'stale' END,
            CASE WHEN a.target=s.anchor_hash THEN 'stable_identity_unchanged' WHEN a.target IS NOT NULL THEN 'stable_identity_modified' ELSE 'anchor_removed_or_unresolved' END
       FROM sources s JOIN jsonb_to_recordset($4::jsonb) a(id text, hash text, target text) ON a.id=s.anchor_id AND a.hash=s.anchor_hash
     ON CONFLICT DO NOTHING`,
    [tenant, source, destination, JSON.stringify(before.nodes.map((node) => ({ id: node.id, hash: node.hash, target: targets.get(node.id) ?? null })))],
  );
}

async function compose(ctx: PeMutationContext, caseId: string, request: Extract<Request, { action: "compose" }>) {
  const { basis, editIds } = request;
  const tenant = ctx.auth.tenantId;
  requireDistinct(editIds);
  const requestHash = semanticHash(request);
  const basisHash = semanticHash(basis);
  const prepared = await peTransaction(ctx, async (db, client) => {
    const previous = await packet(client, tenant, caseId, basis.caseVersion);
    if (previous) return { previous } as const;
    const process = await caseBasis(client, ctx, caseId, basis.caseVersion);
    await requireReviewer(client, ctx, process.committee_config_version_id, caseId);
    await requireExactSources(client, tenant, caseId, process.deal_id, basis);
    const rows = (await client.query<EditRow>(
      `SELECT e.id,e.basis_hash,e.edit,e.author_id,(u.status='active') AS active
         FROM unnest($4::uuid[]) WITH ORDINALITY requested(id,position)
         JOIN finnor_os.pe_ic_packet_edits e ON e.tenant_id=$1 AND e.ic_case_id=$2 AND e.case_version=$3 AND e.id=requested.id
         JOIN finnor_os.users u ON u.tenant_id=e.tenant_id AND u.id=e.author_id ORDER BY requested.position`,
      [tenant, caseId, basis.caseVersion, editIds],
    )).rows;
    requirePacket(rows.length === editIds.length && rows.every((row) => row.basis_hash === basisHash), "IC_PACKET_EDIT_MISMATCH", "Every edit must be staged against this exact Work, workbook, and Case revision");
    const sources = await readSources(db, tenant, basis);
    const cells = await citedAnchors(client, tenant, basis.workbook.versionId);
    const sections = await citedAnchors(client, tenant, basis.deck.versionId);
    return { sources, rows, cells, sections } as const;
  }, { readOnly: true });
  if (prepared.previous) {
    return peTransaction(ctx, async (_db, client) => {
      const found = await client.query<{ committee_config_version_id: string }>(
        "SELECT committee_config_version_id FROM finnor_os.pe_ic_cases WHERE tenant_id=$1 AND id=$2", [tenant, caseId],
      );
      requirePacket(found.rows[0], "IC_PACKET_CASE_NOT_FOUND", "The IC Case is unavailable");
      await requireReviewer(client, ctx, found.rows[0].committee_config_version_id, caseId);
      return replay(prepared.previous!, requestHash);
    }, { readOnly: true });
  }

  const { sources, rows, cells, sections } = prepared;
  const { accepted, outcomes } = composeIcArtifactEdits(sources.workbook.ir, sources.deck.ir, rows, cells, sections);
  if (!accepted.length) return { outcomes };
  const workbookOps = accepted.flatMap((edit) => edit.cells.map((cell) => ({ type: "set_value" as const, ...cell })));
  const deckOps = accepted.flatMap((edit) => edit.sections.map((section) => ({ type: "replace_text" as const, ...section })));
  requirePacket(workbookOps.length <= packetEditLimit && deckOps.length <= packetEditLimit, "IC_PACKET_OPERATION_LIMIT", "The packet exceeds the typed artifact edit limit");
  const workbook = patchWorkbook(new OfficePackage(sources.workbook.bytes), workbookOps);
  const deck = patchPresentation(new OfficePackage(sources.deck.bytes), deckOps);
  const [workbookIR, deckIR] = await Promise.all([interpret(workbook), interpret(deck)]);
  return peTransaction(ctx, async (db, client) => {
    await lockTenantMaterialCutTx(db, tenant);
    const process = await caseBasis(client, ctx, caseId, basis.caseVersion, "update");
    await requireReviewer(client, ctx, process.committee_config_version_id, caseId);
    const previous = await packet(client, tenant, caseId, basis.caseVersion);
    if (previous) return replay(previous, requestHash);
    await requireExactSources(client, tenant, caseId, process.deal_id, basis);
    const staged = await client.query<{ count: number }>(
      `SELECT count(*)::int FROM finnor_os.pe_ic_packet_edits
        WHERE tenant_id=$1 AND ic_case_id=$2 AND case_version=$3 AND basis_hash=$4`,
      [tenant, caseId, basis.caseVersion, basisHash],
    );
    requirePacket(staged.rows[0]?.count === editIds.length, "IC_PACKET_QUEUE_CONFLICT", "The staged edits changed. Refresh the queue before preparing the packet");
    const activeAuthors = [...new Set(outcomes.flatMap((outcome) => outcome.status === "included" ? [outcome.authorId] : []))];
    const active = await client.query("SELECT 1 FROM finnor_os.users WHERE tenant_id=$1 AND id=ANY($2::uuid[]) AND status='active' FOR SHARE", [tenant, activeAuthors]);
    requirePacket(active.rowCount === activeAuthors.length, "IC_PACKET_AUTHORITY_CHANGED", "An edit author's authority changed before the packet was committed");

    const save = async (reference: Basis["deck"], source: typeof sources.deck, bytes: Buffer, ir: SemanticIR) => {
      const version = await appendDocumentVersion(db, {
        tenantId: tenant, documentId: reference.documentId, parentVersionId: reference.versionId,
        bytes, format: source.version.format, mediaType: source.version.media_type, origin: "merge", actor: ctx.auth.userId,
        sourceSystem: citationSource, sourceRef: requestHash,
        head: { kind: "draft", key: `${ctx.auth.userId}:ic:${caseId}:${basis.caseVersion}`, expectedVersionId: null },
      });
      await saveArtifactIRSnapshot(db, tenant, version.id, ir);
      await retainReferences(client, tenant, reference.versionId, version.id, source.ir, ir);
      return { documentId: reference.documentId, versionId: version.id };
    };
    const savedWorkbook = await save(basis.workbook, sources.workbook, workbook, workbookIR);
    const savedDeck = await save(basis.deck, sources.deck, deck, deckIR);
    const presentation = deckIR.nodes.find((node) => node.id === "presentation");
    requirePacket(presentation, "IC_PACKET_FORMAT_MISMATCH", "The resulting deck has no presentation anchor");
    await client.query(
      `INSERT INTO finnor_os.artifact_bindings(tenant_id,version_id,anchor_id,anchor_hash,target_kind,target_id,actor_id,created_by)
       VALUES($1,$2,$3,$4,'document_version',$5,$6,$7)`,
      [tenant, savedDeck.versionId, presentation.id, presentation.hash, savedWorkbook.versionId, ctx.auth.userId, citationSource],
    );
    const workbookChanges = accepted.flatMap(edit => edit.cells.map(keyForCell));
    const receipt: Receipt = { caseId, basis, workbook: savedWorkbook, deck: savedDeck, workbookChanges, outcomes };
    await client.query(
      `INSERT INTO finnor_os.pe_ic_artifact_packets(tenant_id,ic_case_id,case_version,request_hash,workbook_document_id,workbook_version_id,deck_document_id,deck_version_id,prepared_by,receipt)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [tenant, caseId, basis.caseVersion, requestHash, savedWorkbook.documentId, savedWorkbook.versionId, savedDeck.documentId, savedDeck.versionId, ctx.auth.userId, JSON.stringify(receipt)],
    );
    await recordBusinessEvent(db, { tenantId: tenant, entityType: "document", entityId: savedDeck.documentId,
      eventType: "ic_artifact_packet_prepared", source: citationSource,
      payload: { caseId, caseVersion: basis.caseVersion, workbook: savedWorkbook, deck: savedDeck, editCount: accepted.length } });
    return { ...receipt, replayed: false as const };
  }, { isolation: "read committed" });
}

export async function prepareIcArtifactPacket(ctx: PeMutationContext, caseId: string, request: Request) {
  requirePacket(ctx.auth.employeeId, "IC_CANONICAL_EMPLOYEE_REQUIRED", "An authenticated canonical employee is required to edit an IC packet");
  return request.action === "stage" ? stage(ctx, caseId, request) : compose(ctx, caseId, request);
}

export async function readIcArtifactPacketQueue(ctx: PeMutationContext, caseId: string, caseVersion: number, deck: Basis["deck"]) {
  return peTransaction(ctx, async (_db, client) => {
    const tenant = ctx.auth.tenantId;
    const process = await caseBasis(client, ctx, caseId, caseVersion);
    await requireReviewer(client, ctx, process.committee_config_version_id, caseId);
    const rows = (await client.query<{ id: string; basis: Basis; basis_hash: string }>(
      `SELECT id,basis,basis_hash FROM finnor_os.pe_ic_packet_edits
       WHERE tenant_id=$1 AND ic_case_id=$2 AND case_version=$3 AND basis->'deck'->>'documentId'=$4 AND basis->'deck'->>'versionId'=$5
       ORDER BY staged_at,id LIMIT $6`, [tenant, caseId, caseVersion, deck.documentId, deck.versionId, packetEditLimit + 1],
    )).rows;
    requirePacket(rows.length <= packetEditLimit, "IC_PACKET_EDIT_LIMIT", "The staged edit queue exceeds the bounded packet size");
    const groups = new Map<string, { basis: Basis; editIds: string[] }>();
    for (const row of rows) {
      const group = groups.get(row.basis_hash) ?? { basis: row.basis, editIds: [] };
      group.editIds.push(row.id);
      groups.set(row.basis_hash, group);
    }
    return [...groups.values()];
  }, { readOnly: true });
}

/** A composed deck and workbook share one evidence receipt and original case revision. */
export async function requireIcArtifactPacketReview(client: Client, ctx: PeMutationContext, process: CaseRow & { id: string }, input: {
  documentId: string; documentVersionId: string; artifactReviewId?: string;
}): Promise<Receipt | undefined> {
  const rows = (await client.query<{ case_version: number; receipt: Receipt }>(
    `SELECT case_version,receipt FROM finnor_os.pe_ic_artifact_packets WHERE tenant_id=$1 AND deck_document_id=$2
      ORDER BY (deck_version_id=$3) DESC,case_version DESC LIMIT 1`,
    [ctx.auth.tenantId, input.documentId, input.documentVersionId],
  )).rows;
  const packet = rows[0];
  if (!packet) return;
  requirePacket(packet.receipt.caseId === process.id && packet.case_version === Number(process.version) && packet.receipt.deck.versionId === input.documentVersionId,
    "IC_PACKET_STALE_PRECONDITION", "This material change or Case revision requires a fresh exact packet review");
  await requireReviewer(client, ctx, process.committee_config_version_id, process.id);
  await requireExactSources(client, ctx.auth.tenantId, process.id, process.deal_id, packet.receipt.basis);
  const review = (await client.query<{ id: string; state: string; actor_id: string }>(
    "SELECT id,state,actor_id FROM finnor_os.artifact_reviews WHERE tenant_id=$1 AND version_id=$2 ORDER BY created_at DESC,id DESC LIMIT 1",
    [ctx.auth.tenantId, input.documentVersionId],
  )).rows[0];
  requirePacket(review?.id === input.artifactReviewId && review?.state === "approved" && review.actor_id === ctx.auth.userId,
    "IC_PACKET_REVIEW_AUTHORITY_REQUIRED", "Approve this exact deck as its qualified reviewer before selecting the packet");
  return packet.receipt;
}
