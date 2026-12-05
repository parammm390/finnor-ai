import type { PoolClient } from "pg";
import { OPEN_REQUEST_STATES, POSITIVE_DEPENDENCY_STATES } from "./state-machines";

export type DealObjectiveCheckRequest = {
  intent: "open_requests" | "critical_dependencies";
  dealId: string;
};

export type DealObjectiveCheckObservation = DealObjectiveCheckRequest & {
  graphVersion: number;
  dealVersion: number;
  rowCount: number;
  observedAt: string;
};

export function dealObjectiveCheckKey(request: DealObjectiveCheckRequest): string {
  return `${request.intent}:${request.dealId}`;
}

export function dealObjectiveCheckCutKey(observation: Omit<DealObjectiveCheckObservation, "rowCount" | "observedAt">): string {
  return `${dealObjectiveCheckKey(observation)}:${observation.dealVersion}:${observation.graphVersion}`;
}

/** The unfiltered, current rows-empty assertions from the two registered packs.
 * The caller supplies individually authorized roots on one tenant transaction.
 * No page, row contents, work history or unrelated business records leave it. */
export async function observeDealObjectiveChecksTx(client: PoolClient, tenantId: string,
  requests: readonly DealObjectiveCheckRequest[]): Promise<Map<string, DealObjectiveCheckObservation>> {
  if (!requests.length) return new Map();
  const { rows } = await client.query<{
    intent: DealObjectiveCheckRequest["intent"];
    deal_id: string;
    graph_version: number;
    deal_version: number;
    row_count: number;
    observed_at: Date;
  }>(`WITH roots AS MATERIALIZED (
      SELECT DISTINCT x.intent, d.id, d.version, d.graph_version
      FROM jsonb_to_recordset($2::jsonb) AS x(intent text, "dealId" uuid)
      JOIN pe_deals d ON d.tenant_id=$1 AND d.id=x."dealId"
      WHERE active_tenant_vertical($1)='private_equity'
    ), open_requests AS (
      SELECT r.deal_id, count(*)::int AS n
      FROM roots JOIN pe_requests r ON r.tenant_id=$1 AND r.deal_id=roots.id
      WHERE roots.intent='open_requests' AND r.state=ANY($3::text[])
      GROUP BY r.deal_id
    ), open_dependencies AS (
      SELECT e.deal_id, count(*)::int AS n
      FROM roots JOIN pe_dependencies e ON e.tenant_id=$1 AND e.deal_id=roots.id
      LEFT JOIN pe_deal_graph_nodes n ON n.tenant_id=$1 AND n.deal_id=e.deal_id
        AND n.entity_type=e.blocker_type AND n.entity_id=e.blocker_id
        AND n.entity_type=ANY($4::text[])
      WHERE roots.intent='critical_dependencies' AND e.removed_at IS NULL
        AND NOT coalesce(($5::jsonb -> e.blocker_type) ? n.state, false)
      GROUP BY e.deal_id
    )
    SELECT roots.intent, roots.id AS deal_id, roots.graph_version, roots.version AS deal_version,
      CASE WHEN roots.intent='open_requests' THEN coalesce(r.n,0) ELSE coalesce(e.n,0) END AS row_count,
      statement_timestamp() AS observed_at
    FROM roots LEFT JOIN open_requests r ON r.deal_id=roots.id
      LEFT JOIN open_dependencies e ON e.deal_id=roots.id`, [tenantId, JSON.stringify(requests),
    OPEN_REQUEST_STATES, Object.keys(POSITIVE_DEPENDENCY_STATES), JSON.stringify(POSITIVE_DEPENDENCY_STATES)]);
  return new Map(rows.map(row => {
    const observation = { intent: row.intent, dealId: row.deal_id, graphVersion: row.graph_version,
      dealVersion: row.deal_version, rowCount: row.row_count, observedAt: row.observed_at.toISOString() };
    return [dealObjectiveCheckKey(observation), observation];
  }));
}

/** Child mutations of these PE owners advance graph_version through their Deal
 * trigger. Share-lock the Deal when consuming a result so its cut survives
 * through the consumer's own commit. */
export async function dealObjectiveCheckCutCurrentTx(client: PoolClient, tenantId: string,
  observation: DealObjectiveCheckObservation): Promise<boolean> {
  return (await currentDealObjectiveCheckCutsTx(client, tenantId, [observation])).has(dealObjectiveCheckCutKey(observation));
}

export async function currentDealObjectiveCheckCutsTx(client: PoolClient, tenantId: string,
  observations: readonly DealObjectiveCheckObservation[]): Promise<Set<string>> {
  if (!observations.length) return new Set();
  const result = await client.query<{ intent: DealObjectiveCheckRequest["intent"]; deal_id: string; version: number; graph_version: number }>(`SELECT o.intent,d.id AS deal_id,d.version,d.graph_version
    FROM jsonb_to_recordset($2::jsonb) AS o(intent text,"dealId" uuid,"dealVersion" integer,"graphVersion" integer)
    JOIN pe_deals d ON d.tenant_id=$1 AND d.id=o."dealId" AND d.version=o."dealVersion" AND d.graph_version=o."graphVersion"
    WHERE active_tenant_vertical($1)='private_equity' ORDER BY d.id FOR SHARE OF d`, [tenantId, JSON.stringify(observations)]);
  return new Set(result.rows.map(row => dealObjectiveCheckCutKey({ intent: row.intent, dealId: row.deal_id,
    dealVersion: row.version, graphVersion: row.graph_version })));
}
