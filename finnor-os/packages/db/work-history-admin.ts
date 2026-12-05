import { createHash } from "node:crypto";
import type pg from "pg";

type Client = Pick<pg.Client, "query">;

interface RawEvent {
  id: string;
  work_id: string;
  at: string;
  record: string;
}
export interface WorkEventSegment {
  id: string;
  tenantId: string;
  sha256: string;
  records: string[];
}
export interface PreparedWorkEventSegment extends WorkEventSegment {
  eventIds: string[];
  workIds: string[];
}

const canonicalRow = `jsonb_build_array(e.id, e.tenant_id, e.work_id, e.seq, e.event_type,
  e.from_status, e.to_status, e.payload, e.created_at::text)::text`;
const eventColumns = `e.id::text, e.work_id::text, e.created_at::text AS at, ${canonicalRow} AS record`;
const activeHold = `EXISTS (SELECT 1 FROM finnor_os.data_retention_holds h
  WHERE h.tenant_id = e.tenant_id AND h.resource_type = 'work' AND h.resource_id = e.work_id AND h.released_at IS NULL)`;

function segmentHash(records: readonly string[]) {
  const hash = createHash("sha256");
  for (const record of records) hash.update(record).update("\n");
  return hash.digest("hex");
}

async function scopedTransaction<T>(client: Client, begin: string, fn: () => Promise<T>): Promise<T> {
  await client.query(begin);
  try {
    await client.query("SET LOCAL DateStyle = 'ISO, YMD'");
    await client.query("SET LOCAL TimeZone = 'UTC'");
    const result = await fn();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

export async function selectWorkEventSegment(
  primary: Client, tenantId: string, before: string, maxRows = 2048,
): Promise<PreparedWorkEventSegment | null> {
  if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > 2048) throw new Error("Invalid Work event segment size");
  return scopedTransaction(primary, "BEGIN READ ONLY", async () => {
    const { rows } = await primary.query<RawEvent>(`
      SELECT ${eventColumns} FROM finnor_os.work_events e
      WHERE e.tenant_id = $1 AND e.created_at < $2::timestamptz AND NOT ${activeHold}
      ORDER BY e.created_at, e.id LIMIT $3
    `, [tenantId, before, maxRows]);
    if (!rows.length) return null;
    const records = rows.map(row => row.record);
    const sha256 = segmentHash(records);
    const id = `${sha256.slice(0,8)}-${sha256.slice(8,12)}-8${sha256.slice(13,16)}-a${sha256.slice(17,20)}-${sha256.slice(20,32)}`;
    const workIds = [...new Set(rows.map(row => row.work_id))].sort();
    return { id, tenantId, sha256, records, eventIds: rows.map(row => row.id), workIds };
  });
}

export async function storeWorkEventSegment(writer: Client, segment: WorkEventSegment) {
  if (segmentHash(segment.records) !== segment.sha256) throw new Error("Work event copy source digest mismatch");
  await writer.query("SELECT finnor_work_history.store_segment($1,$2,$3,$4,$5::jsonb)", [
    segment.id, segment.tenantId, segment.records.length, segment.sha256, `[${segment.records.join(",")}]`,
  ]);
}

export async function readVerifiedWorkEventSegment(reader: Client, locator: {
  id: string; tenantId: string; sha256: string; rowCount: number;
}): Promise<WorkEventSegment> {
  return scopedTransaction(reader, "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", async () => {
    const { rows: [receipt] } = await reader.query<{ row_count: number; sha256: string }>(
      "SELECT row_count, sha256 FROM finnor_work_history.segments WHERE id = $1 AND tenant_id = $2",
      [locator.id, locator.tenantId],
    );
    const { rows } = await reader.query<{ record: string }>(`
      SELECT ${canonicalRow} AS record FROM finnor_work_history.events e
      WHERE e.segment_id = $1 AND e.tenant_id = $2 ORDER BY e.created_at, e.id
    `, [locator.id, locator.tenantId]);
    const records = rows.map(row => row.record);
    if (!receipt || receipt.row_count !== locator.rowCount || rows.length !== locator.rowCount ||
        receipt.sha256 !== locator.sha256 || segmentHash(records) !== locator.sha256) {
      throw new Error(`Work event archive verification failed for ${locator.id}`);
    }
    return { id: locator.id, tenantId: locator.tenantId, sha256: locator.sha256, records };
  });
}

export async function verifyConfiguredWorkEventSegment(primary: Client, segment: WorkEventSegment, verifyRows = false) {
  const { rows: [remote] } = await primary.query<{ row_count: number; sha256: string }>(`
    SELECT * FROM finnor_work_history.dblink(finnor_work_history.archive_connection(),
      format('SELECT row_count, sha256 FROM finnor_work_history.segments WHERE id = %L::uuid AND tenant_id = %L::uuid',
        $1::uuid, $2::uuid)) AS m(row_count int, sha256 text)
  `, [segment.id, segment.tenantId]);
  if (remote?.row_count !== segment.records.length || remote.sha256 !== segment.sha256) {
    throw new Error("Configured Work history read replica does not have the verified segment");
  }
  if (verifyRows) {
    const { rows } = await primary.query<{ record: string }>(`
      SELECT * FROM finnor_work_history.dblink(finnor_work_history.archive_connection(),
        format('SELECT record FROM finnor_work_history.segment_records(%L::uuid,%L::uuid)', $1::uuid, $2::uuid))
      AS r(record text)
    `, [segment.id, segment.tenantId]);
    if (rows.length !== segment.records.length || rows.some((row, index) => row.record !== segment.records[index])) {
      throw new Error("Restored Work event archive differs from the paired backup");
    }
  }
}

export async function publishWorkEventSegment(primary: Client, independentReader: Client, segment: PreparedWorkEventSegment) {
  const verified = await readVerifiedWorkEventSegment(independentReader, {
    id: segment.id, tenantId: segment.tenantId, sha256: segment.sha256, rowCount: segment.records.length,
  });
  if (verified.records.some((record, index) => record !== segment.records[index])) {
    throw new Error("Work event copy and independent read differ");
  }
  await verifyConfiguredWorkEventSegment(primary, verified, true);
  return scopedTransaction(primary, "BEGIN", async () => {
    await primary.query("SELECT pg_advisory_xact_lock(hashtextextended($1::uuid::text, 842700))", [segment.tenantId]);
    const { rows: [published] } = await primary.query<{ sha256: string }>(
      "SELECT sha256 FROM finnor_os.work_event_archive_manifest WHERE id = $1 AND tenant_id = $2", [segment.id, segment.tenantId]);
    if (published) {
      if (published.sha256 !== segment.sha256) throw new Error("Published Work segment digest differs");
      return false;
    }
    // Work owners acquired this row fence before allocating sequence. Late rows
    // are never deleted by a broad cutoff. A newly placed hold vetoes eviction.
    await primary.query("LOCK TABLE finnor_os.data_retention_holds IN SHARE MODE");
    await primary.query("LOCK TABLE finnor_os.work_events IN ROW EXCLUSIVE MODE");
    const dependencies = await primary.query(`
      SELECT 1 FROM pg_catalog.pg_constraint
      WHERE contype = 'f' AND confrelid = 'finnor_os.work_events'::regclass LIMIT 1
    `);
    if (dependencies.rowCount) throw new Error("An installed foreign key depends on hot Work event rows");
    const works = await primary.query(
      "SELECT id FROM finnor_os.works WHERE tenant_id = $1 AND id = ANY($2::uuid[]) ORDER BY id FOR NO KEY UPDATE",
      [segment.tenantId, segment.workIds],
    );
    if (works.rowCount !== segment.workIds.length) throw new Error("Work event archive parent changed");
    await primary.query(`
      SELECT pg_advisory_xact_lock(key) FROM (
        SELECT DISTINCT hashtextextended(id::text, 842701) AS key FROM unnest($1::uuid[]) u(id) ORDER BY key
      ) locks
    `, [segment.eventIds]);
    const { rows } = await primary.query<RawEvent>(`
      SELECT ${eventColumns} FROM finnor_os.work_events e
      WHERE e.tenant_id = $1 AND e.id = ANY($2::uuid[]) AND NOT ${activeHold}
      ORDER BY e.created_at, e.id FOR UPDATE OF e
    `, [segment.tenantId, segment.eventIds]);
    if (rows.length !== verified.records.length || rows.some((row, index) => row.record !== verified.records[index])) {
      throw new Error("Work event source changed or a legal hold blocked publication");
    }
    const workIds = [...new Set(rows.map(row => row.work_id))].sort();
    await primary.query(`
      INSERT INTO finnor_os.work_event_archive_manifest
        (id, tenant_id, first_at, first_id, last_at, last_id, first_work_id, last_work_id, row_count, sha256)
      VALUES ($1,$2,$3::timestamptz,$4,$5::timestamptz,$6,$7,$8,$9,$10)
    `, [segment.id, segment.tenantId, rows[0]!.at, rows[0]!.id, rows.at(-1)!.at, rows.at(-1)!.id,
      workIds[0], workIds.at(-1), rows.length, segment.sha256]);
    await primary.query(`
      WITH selected AS (
        SELECT tenant_id, work_id, seq, CASE WHEN event_type IN ('input_received','recovery_input_received')
          AND payload->>'workInputId' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
          THEN (payload->>'workInputId')::uuid END AS input_id
        FROM finnor_os.work_events WHERE tenant_id = $1 AND id = ANY($2::uuid[])
      )
      INSERT INTO finnor_os.work_event_archive_bounds AS b (tenant_id,work_id,high_water,intake_sequences,intake_ids)
      SELECT tenant_id, work_id, max(seq),
        coalesce(array_agg(seq ORDER BY seq) FILTER (WHERE input_id IS NOT NULL), '{}'::int[]),
        coalesce(array_agg(input_id ORDER BY seq) FILTER (WHERE input_id IS NOT NULL), '{}'::uuid[])
      FROM selected GROUP BY tenant_id, work_id
      ON CONFLICT (work_id) DO UPDATE SET high_water = greatest(b.high_water, excluded.high_water),
        intake_sequences = b.intake_sequences || excluded.intake_sequences,
        intake_ids = b.intake_ids || excluded.intake_ids
    `, [segment.tenantId, segment.eventIds]);
    const deleted = await primary.query("DELETE FROM finnor_os.work_events WHERE tenant_id = $1 AND id = ANY($2::uuid[])",
      [segment.tenantId, segment.eventIds]);
    if (deleted.rowCount !== verified.records.length) throw new Error("Work event eviction count differs");
    return true;
  });
}

export async function readWorkEventLocators(primary: Client, tenantId?: string) {
  const { rows } = await primary.query<{ id: string; tenantId: string; sha256: string; rowCount: number }>(
    `SELECT id, tenant_id AS "tenantId", sha256, row_count AS "rowCount" FROM finnor_os.work_event_archive_manifest
      WHERE $1::uuid IS NULL OR tenant_id = $1 ORDER BY tenant_id,id`, [tenantId ?? null]);
  return rows;
}

/** Reverse publication for a tenant with the archive and primary admin connected.
 * The restored rows and locator removal share a primary transaction. */
export async function rehydrateWorkEventHistory(primary: Client, independentReader: Client, tenantId: string) {
  return scopedTransaction(primary, "BEGIN", async () => {
    await primary.query("SELECT pg_advisory_xact_lock(hashtextextended($1::uuid::text, 842700))", [tenantId]);
    await primary.query(`SELECT w.id FROM finnor_os.works w JOIN finnor_os.work_event_archive_bounds b
      ON b.work_id=w.id AND b.tenant_id=w.tenant_id WHERE b.tenant_id=$1 ORDER BY w.id FOR NO KEY UPDATE OF w`, [tenantId]);
    const locators = await readWorkEventLocators(primary, tenantId);
    // The exact originals are already reserved by the archive uniqueness guard.
    // Only the privileged restore operator can suspend it inside this transaction.
    await primary.query("SET LOCAL session_replication_role = replica");
    let restored = 0;
    for (const locator of locators) {
      const archive = await readVerifiedWorkEventSegment(independentReader, locator);
      const inserted = await primary.query(`
        INSERT INTO finnor_os.work_events (id, tenant_id, work_id, seq, event_type, from_status, to_status, payload, created_at)
        SELECT (e->>0)::uuid, (e->>1)::uuid, (e->>2)::uuid, (e->>3)::int, e->>4, e->>5, e->>6, e->7, (e->>8)::timestamptz
        FROM jsonb_array_elements($1::jsonb) e JOIN finnor_os.works w ON w.id=(e->>2)::uuid AND w.tenant_id=(e->>1)::uuid
      `, [`[${archive.records.join(",")}]`]);
      if (inserted.rowCount !== locator.rowCount) throw new Error("Work event rehydration count differs");
      restored += locator.rowCount;
    }
    await primary.query("SET LOCAL session_replication_role = DEFAULT");
    await primary.query("DELETE FROM finnor_os.work_event_archive_manifest WHERE tenant_id=$1", [tenantId]);
    await primary.query("DELETE FROM finnor_os.work_event_archive_bounds WHERE tenant_id=$1", [tenantId]);
    return restored;
  });
}
