import type { PoolClient } from "pg";

// Work IDs come only from the employee-visible page in this same snapshot.
// Recheck ownership and assignment here too. No other Work, raw provider
// payload, money total or claim of finance recognition leaves this query.
export async function readSupplierExceptions(client: Pick<PoolClient, "query">,
  tenantId: string, employeeId: string, ids: string[]) {
  if (ids.length > 20) throw Error("Supplier review exceeds the Desk page");
  if (!ids.length) return new Map<string, never>();
  const {rows} = await client.query<{
    workId: string; waiting: number; disputed: number; superseded: number;
    transferred: number; overdue: number; approval: number; deadline: string;
  }>(`WITH obligations AS MATERIALIZED (
    SELECT c.tenant_id, c.work_id, c.effect_id, c.original_deadline_at, c.approved_at, c.settled_at,
      c.original_owner_id <> coalesce(w.current_owner_id,w.created_by) AS transferred,
      e.status AS effect_status, a.status AS action_status,
      h.version_id IS DISTINCT FROM c.source_version_id OR d.archived_at IS NOT NULL AS superseded
    FROM finnor_os.standing_settlement_commitments c
    JOIN finnor_os.works w ON (w.tenant_id,w.id)=(c.tenant_id,c.work_id)
    JOIN finnor_os.business_effects e ON (e.tenant_id,e.id)=(c.tenant_id,c.effect_id)
    JOIN finnor_os.domain_actions a ON (a.tenant_id,a.id)=(c.tenant_id,c.action_id)
    LEFT JOIN finnor_os.document_versions v ON (v.tenant_id,v.id)=(c.tenant_id,c.source_version_id)
    LEFT JOIN finnor_os.documents d ON d.tenant_id=c.tenant_id AND d.id=v.document_id
    LEFT JOIN finnor_os.document_version_heads h ON h.tenant_id=c.tenant_id AND h.document_id=v.document_id
      AND h.kind='current' AND h.head_key='default'
    WHERE c.tenant_id=$1 AND c.work_id=ANY($2::uuid[]) AND (w.current_owner_id=$3 OR w.assigned_to=$3)
  ), reads AS (
    SELECT b.tenant_id, b.effect_id,
      bool_or(b.classification='divergent') OR count(DISTINCT b.operation_id)>1
        OR count(DISTINCT b.evidence->'observed') FILTER (WHERE b.classification='present')>1 AS disputed,
      max(b.checked_at) FILTER (WHERE b.classification='present') AS last_present,
      max(b.checked_at) FILTER (WHERE b.classification='unknown') AS last_unknown
    FROM finnor_os.standing_settlement_readbacks b JOIN obligations c USING(tenant_id,effect_id)
    GROUP BY b.tenant_id,b.effect_id
  ), classified AS (
    SELECT c.work_id, c.original_deadline_at,
      CASE
        WHEN r.disputed OR c.effect_status='divergent' THEN 'disputed'
        WHEN r.last_unknown IS NOT NULL AND (r.last_present IS NULL OR r.last_unknown>=r.last_present)
          OR c.effect_status='reconciliation_required' THEN 'waiting'
        WHEN c.settled_at IS NOT NULL THEN CASE WHEN r.last_present IS NULL THEN 'waiting' END
        WHEN c.action_status='rejected' OR c.effect_status='cancelled' THEN NULL
        WHEN c.superseded THEN 'superseded'
        WHEN c.transferred THEN 'transferred'
        WHEN c.approved_at IS NULL THEN 'approval'
        ELSE 'waiting'
      END AS reason
    FROM obligations c LEFT JOIN reads r USING(tenant_id,effect_id)
  )
  SELECT work_id AS "workId", count(*) FILTER (WHERE reason='waiting')::int AS waiting,
    count(*) FILTER (WHERE reason='disputed')::int AS disputed,
    count(*) FILTER (WHERE reason='superseded')::int AS superseded,
    count(*) FILTER (WHERE reason='transferred')::int AS transferred,
    count(*) FILTER (WHERE reason='approval')::int AS approval,
    count(*) FILTER (WHERE original_deadline_at<=statement_timestamp())::int AS overdue,
    to_char(min(original_deadline_at) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS deadline
  FROM classified WHERE reason IS NOT NULL GROUP BY work_id`, [tenantId, ids, employeeId]);
  return new Map(rows.map(({workId,...summary}) => [workId,summary]));
}
