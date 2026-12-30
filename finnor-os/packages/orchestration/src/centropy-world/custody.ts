import { z } from "zod";
import { sha256 } from "../../../planning/src/canonical";
import type { AcceptedMandate } from "../../../shared-types/src/mandate-v1";
import type { Origin } from "../../../shared-types/src/mission-evidence";
import type { ActivitySource } from "../mandate-journeys";

const reference = z.object({
  derivedFrom: z.array(z.string().uuid()).max(16).optional(),
  companyId: z.string().uuid().optional(), tenantId: z.string().uuid().optional(),
  workId: z.string().uuid().optional(), workInputId: z.string().uuid().optional(),
  originId: z.string().trim().min(1).max(512).optional(),
  affiliateId: z.string().trim().min(1).max(512).optional(),
  documentId: z.string().trim().min(1).max(512).optional(),
  publisher: z.string().trim().min(1).max(512).optional(),
  canonicalUrl: z.string().trim().min(1).max(2048).optional(),
});

// A declaration can narrow use, never authorize it. No source labels leave
// the reader. Union all lineage declarations, even if the snapshot says [].
export function sourceCustody(m: AcceptedMandate, declarations: unknown[], companyId?: string) {
  const links = z.array(reference).max(67).safeParse(declarations);
  if (!links.success) return;
  const parents = new Set<string>(), families = new Set<string>();
  for (const link of links.data) {
    if ((link.tenantId && link.tenantId !== m.tenantId) ||
        (link.companyId && link.companyId !== companyId)) return;
    if ((link.workId && link.workId !== m.workId) || (link.workInputId && link.workInputId !== m.workInputId)) return;
    for (const id of link.derivedFrom ?? []) parents.add(id.toLowerCase());
    for (const key of ["originId", "affiliateId", "documentId", "publisher", "canonicalUrl"] as const) {
      const value = link[key];
      if (!value) continue;
      const identity = key === "canonicalUrl" ? value.split(/[?#]/,1)[0]! : value;
      families.add(sha256([key === "documentId" ? "originId" : key, identity.normalize("NFKC").toLowerCase()]));
    }
  }
  if (parents.size > 16) return;
  return { parents: [...parents].sort(), families: [...families] };
}

// A publisher and a common ancestor can connect two different aliases
// transitively. Build the components once per authorized company and cut.
export function relatedSources(sources: ActivitySource[]) {
  const parent = new Map<string, string>();
  function root(x: string): string {
    let y = x;
    while (parent.has(y)) y = parent.get(y)!;
    if (x !== y) parent.set(x, y);
    return y;
  }
  const source = (o: Origin) => "source/" + o.sourceId;
  for (const s of sources) {
    const home = root(source(s.origin));
    // Recompute here as a guard for non-database callers as well. Exact
    // re-exports may connect otherwise unrelated aliases.
    for (const family of [...s.families ?? [], "body/" + sha256(s.content)]) {
      const other = root(s.companyId + "/" + family);
      if (home !== other) parent.set(other, home);
    }
  }
  return (origin: Origin) => root(source(origin));
}

// A connected object's identity lives in Core. Never let an uploader strip
// that link by editing a title, URL or snapshot. Query only already permitted
// editions. A connection is negative evidence of independence, not a trust mark.
export async function connectedLineageTx(client: import("pg").PoolClient, tenant:string, versions:string[]) {
  const families = new Map<string,Set<string>>(), rejected = new Set<string>();
  if (versions.length) {
    const {rows} = await client.query<{id:string; producer:string; object_key:string; usable:boolean}>(`
      SELECT DISTINCT o.evidence_version_id AS id,
        encode(sha256(convert_to(o.integration_id::text,'UTF8')),'hex') AS producer,
        encode(sha256(convert_to(jsonb_build_array(o.provider,o.external_object_type,o.external_id)::text,'UTF8')),'hex') AS object_key,
        NOT o.provider_deleted AND coalesce(o.conflict_state,'none')='none'
          AND o.materialization_status IN ('observed','mapped','evidence_only','created','updated','unchanged','duplicate')
          AND coalesce(o.mapping_status,'mapped') NOT IN ('ambiguous','tombstoned','unresolved')
          AND greatest(o.observed_at,o.received_at,o.retrieved_at)<=statement_timestamp() AS usable
      FROM finnor_os.external_ref_observations o
      WHERE o.tenant_id=$1 AND o.evidence_version_id=ANY($2::uuid[])
      ORDER BY 1,2,3,4 LIMIT 4097`,[tenant,versions]);
    if (rows.length>4096) return;
    for (const r of rows) {
      if (!r.usable) rejected.add(r.id);
      const links = families.get(r.id) ?? new Set<string>();
      links.add("connection/"+r.producer);
      links.add("object/"+r.object_key);
      families.set(r.id,links);
    }
  }
  return {families,rejected};
}
