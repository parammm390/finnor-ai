import type { NodeExecutionResult } from "@finnor/underwriting";
import type { Db } from "@finnor/db";
import { loadDocumentVersion } from "@finnor/data-platform";
import { parseDocument } from "@finnor/document-ir";
import { OfficePackage, sha256 } from "@finnor/ooxml";
import { parsePresentation } from "@finnor/presentation-ir";
import { parseWorkbook } from "@finnor/spreadsheet-ir";
import type { PeClient } from "./repository";
import { PeDomainError } from "./types";

type Packet = { tenant:string; caseId:string; memo:string | null; deck:string | null;
  recommendation:string | null; run:string | null };
type DocumentPin = { kind:string; document_id:string; document_version_id:string; anchor_id:string | null;
  anchor_hash:string | null; workbook_changes:unknown; byte_sha256:string; size_bytes:string };

function unavailable(): never {
  throw new PeDomainError("IC_AUTHORITY_DENIED", "Packet evidence unavailable");
}

// Only the current selection and its attached citations can name files.
// A browser cannot request arbitrary document IDs or neighboring worksheet cells.
export async function ballotDocumentPins(client: PeClient, p: Packet) {
  if (!p.memo || !p.recommendation || !p.run) unavailable();
  const { rows } = await client.query<DocumentPin>(`
    WITH refs AS (
      SELECT m.artifact_role::text kind, m.document_id,m.document_version_id,NULL::text anchor_id,NULL::text anchor_hash,NULL::jsonb workbook_changes
      FROM finnor_os.pe_ic_memos m WHERE m.tenant_id=$1 AND m.ic_case_id=$2 AND m.id IN ($3,$4)
      UNION ALL
      SELECT 'WORKBOOK_CHANGES', a.workbook_document_id, a.workbook_version_id, NULL, NULL, a.receipt->'workbookChanges'
      FROM finnor_os.pe_ic_memos m
      JOIN finnor_os.pe_ic_artifact_packets a ON a.tenant_id=m.tenant_id AND a.ic_case_id=m.ic_case_id
        AND a.deck_document_id=m.document_id AND a.deck_version_id=m.document_version_id
      WHERE m.tenant_id=$1 AND m.ic_case_id=$2 AND m.id=$4 AND m.artifact_role='DECK'
      UNION ALL
      SELECT l.source_kind::text,l.document_id,l.document_version_id,l.anchor_id,l.anchor_hash,NULL::jsonb
      FROM finnor_os.pe_ic_source_links l WHERE l.tenant_id=$1 AND l.ic_case_id=$2
        AND NOT (l.source_kind='UNDERWRITING_RUN' AND l.underwriting_run_id IS NOT DISTINCT FROM $6) AND (
        (l.owner_kind='RECOMMENDATION' AND l.owner_id=$5)
        OR (l.owner_kind='QUESTION' AND EXISTS (SELECT 1 FROM finnor_os.pe_ic_questions q
          WHERE q.tenant_id=l.tenant_id AND q.ic_case_id=l.ic_case_id AND q.id=l.owner_id
            AND q.state NOT IN ('WAIVED','SUPERSEDED'))))
    )
    SELECT refs.*, v.byte_sha256,v.size_bytes FROM refs
      LEFT JOIN finnor_os.document_versions v ON v.tenant_id=$1 AND v.document_id=refs.document_id
        AND v.id=refs.document_version_id
      ORDER BY kind DESC, document_version_id, anchor_id LIMIT 65`,
    [p.tenant,p.caseId,p.memo,p.deck,p.recommendation,p.run]);
  if (!rows.some(r => r.kind === "MEMO") || (p.deck && !rows.some(r => r.kind === "DECK"))
      || rows.length > 64 || rows.some(r => !r.document_id || !r.byte_sha256 || !["MEMO","DECK","WORKBOOK_CHANGES","ARTIFACT_ANCHOR"].includes(r.kind))) unavailable();
  const versions = new Map(rows.map(r => [r.document_version_id, r]));
  if ([...versions.values()].reduce((n,r) => n + Number(r.size_bytes), 0) > 8_000_000) unavailable();
  return { rows, versions, ids: [...new Set(rows.map(r => r.document_id))] };
}

export async function readBallotDocuments(db: Db, client: PeClient, p: Packet,
  authorize: (ids:string[]) => Promise<void>) {
  if (!p.run) unavailable();
  const { rows, versions, ids } = await ballotDocumentPins(client, p);
  await authorize(ids);
  const result: Array<{kind:string; versionId:string; sha256:string; lines:string[]}> = [];
  for (const [versionId,pin] of versions) {
    const file = await loadDocumentVersion(db,p.tenant,pin.document_id,versionId);
    if (!file || sha256(file.bytes) !== pin.byte_sha256) unavailable();
    const pkg = await OfficePackage.open(file.bytes, Date.now() + 5000);
    const ir = pkg.format === "docx" ? parseDocument(pkg) : pkg.format === "pptx" ? parsePresentation(pkg)
      : pkg.format === "xlsx" ? parseWorkbook(pkg) : unavailable();
    const nodes = new Map(ir.nodes.map(n => [n.id,n]));
    for (const ref of rows.filter(r => r.document_version_id === versionId)) {
      let lines: string[];
      if (ref.kind === "WORKBOOK_CHANGES") {
        // The composition receipt, never a query parameter, selects which cells a voter sees.
        const changes = ref.workbook_changes;
        if (pkg.format !== "xlsx" || !Array.isArray(changes) || !changes.length || changes.length > 4096) unavailable();
        lines = changes.map(id => {
          const node = typeof id === "string" && nodes.get(id);
          if (!node || node.kind !== "cell" || node.data.formula !== null || node.data.type === "e") unavailable();
          return String(node.data.sheet) + "!" + String(node.data.address) + " · " + (node.data.value == null ? "(cleared)" : String(node.data.value));
        });
      } else if (ref.kind === "ARTIFACT_ANCHOR") {
        const node = ref.anchor_id && nodes.get(ref.anchor_id);
        if (!node || node.hash !== ref.anchor_hash) unavailable();
        const data = node.data;
        if (node.kind === "cell") {
          if (data.formula !== null || data.value == null || data.type === "e") unavailable();
          lines = [String(data.sheet) + "!" + String(data.address) + " · " + String(data.value)];
        } else if (typeof data.text === "string" && data.text.trim()) lines = [data.text];
        else unavailable();
      } else {
        if (pkg.format === "xlsx" || ir.nodes.some(n => n.data.revision || n.kind === "image" || n.kind === "chart"
          || (Array.isArray(n.data.chartRefs) && n.data.chartRefs.length))) unavailable();
        lines = ir.nodes.flatMap(n => ["paragraph","shape","table"].includes(n.kind)
          && (pkg.format !== "docx" || n.kind === "paragraph") && typeof n.data.text === "string" && n.data.text.trim() ? [n.data.text] : []);
      }
      if (!lines.length) unavailable();
      result.push({ kind:ref.kind, versionId, sha256:ref.byte_sha256, lines });
    }
  }
  const run = (await client.query<{result_hash:string; outputs:Record<string,NodeExecutionResult>}>(
    "SELECT result_hash,result->'outputs' outputs FROM finnor_os.underwriting_runs WHERE tenant_id=$1 AND id=$2 AND status='SUCCEEDED' AND validity='VALID'",
    [p.tenant,p.run])).rows[0];
  if (!run || !run.outputs) unavailable();
  const outputs = Object.values(run.outputs).flatMap(o => {
    const unit = [o.currency, o.unit, o.truthClass].filter(Boolean).join(" · ");
    return typeof o.value === "object" ? Object.entries(o.value).map(([period,value]) => o.nodeId + " / " + period + " = " + value + " · " + unit)
      : [o.nodeId + " = " + o.value + " · " + unit];
  });
  if (!outputs.length) unavailable();
  result.push({kind:"UNDERWRITING_RUN",versionId:p.run,sha256:run.result_hash.replace(/^sha256:/,""),lines:outputs});
  if (Buffer.byteLength(JSON.stringify(result)) > 512_000) unavailable();
  await authorize(ids);
  return result;
}
